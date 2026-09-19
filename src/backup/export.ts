import { createHash } from 'node:crypto'
import { keyPath, must, type Api } from '../api/client.js'
import { CliError, UsageError } from '../api/errors.js'
import type { components } from '../api/schema.js'
import type { Io } from '../io.js'
import {
  documentPath,
  requireAssetId,
  type ArchiveWriter,
  type ArchivedDocument,
  type AssetView,
  type DocumentView,
  type Manifest,
  type VersionView,
} from './archive.js'

type AssetPage = components['schemas']['AssetPage']
type DocumentPage = components['schemas']['DocumentPage']
type VersionPage = components['schemas']['VersionPage']

export interface ExportOptions {
  /** The environments to walk; every one of them by default. */
  envs?: string[]
  /** `false` writes `assets/index.json` and leaves the bytes out (`--no-assets`). */
  assets: boolean
  /** How many reads to hold open at once (spec §8.2: four). */
  concurrency: number
  progress?: (line: string) => void
}

const PAGE = '100'

/** Every archived file is pretty JSON with a trailing newline, so a diff of two backups reads. */
const json = (value: unknown) => JSON.stringify(value, null, 2) + '\n'

/** `url` is plain on a public file and signed and expiring on a private one: never archived. */
function withoutUrl(asset: AssetView): Omit<AssetView, 'url'> {
  const rest = { ...asset }
  delete (rest as { url?: string }).url
  return rest
}

/**
 * `fn` over `items`, never more than `limit` of them running (spec §8.2). The first
 * failure stops the walk: no further item is started, and the ones already running are
 * awaited before the error is thrown, so a caller never sees a failure while a write is
 * still in flight against its archive.
 */
export async function pool<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  let failure: { error: unknown } | undefined
  const worker = async () => {
    for (let i = next++; i < items.length && !failure; i = next++) {
      try {
        results[i] = await fn(items[i])
      } catch (error) {
        failure ??= { error }
        return
      }
    }
  }
  // Every worker settles: the rejection is held and rethrown once none is running.
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker))
  if (failure) throw failure.error
  return results
}

/** The settings document of a folder — the root's is `_index` on its own. */
const INDEX = '_index'

/** Every folder an ordered set of keys implies: `a/b/c` implies `a` and `a/b`. */
export function foldersOf(keys: Iterable<string>): string[] {
  const found = new Set<string>()
  for (const key of keys) {
    const segments = key.split('/')
    for (let i = 1; i < segments.length; i++) found.add(segments.slice(0, i).join('/'))
  }
  return [...found].sort()
}

/** A 404 is an answer here: not every folder has an `_index`, not every component a locale. */
function orMissing<T>(result: { data?: T; error?: unknown; response: Response }): T | null {
  if (result.response.status === 404) return null
  return must(result)
}

/** The version metadata with the body under `body`, so it is never carried twice. */
const archivedVersion = (version: VersionView): VersionView & { body: unknown } => {
  const { content, ...rest } = version
  return { ...rest, body: content ?? null }
}

/**
 * Walks a project into an archive in the order §8.1 lays it out: the project, its
 * environments and folders, then each environment's documents with their history,
 * then the files. Anything the credential may not read, and the two lists this tool
 * does not hold at all, are recorded in `skipped` and the backup still succeeds
 * (spec §8.2).
 */
export async function exportProject(
  api: Api,
  io: Pick<Io, 'fetch' | 'now' | 'version'>,
  apiUrl: string,
  project: string,
  writer: ArchiveWriter,
  options: ExportOptions,
): Promise<Manifest> {
  const path = { project }
  const counts = { environments: 0, documents: 0, versions: 0, assets: 0, bytes: 0 }
  const skipped: Manifest['skipped'] = []
  const say = options.progress ?? (() => {})

  const projectView = must(await api.GET('/api/v1/projects/{project}', { params: { path } }))
  await writer.file('project.json', json(projectView))

  const environments = must(
    await api.GET('/api/v1/projects/{project}/environments', { params: { path } }),
  )
  await writer.file('environments.json', json(environments))

  const folders = must(await api.GET('/api/v1/projects/{project}/folders', { params: { path } }))
  await writer.file('folders.json', json(folders.items))

  const wanted = options.envs
  if (wanted) {
    const missing = wanted.filter((key) => !environments.some((e) => e.key === key))
    if (missing.length) {
      // A flag naming an environment that is not there is a usage problem (spec §5.3).
      throw new UsageError(
        `${project} has no environment ${missing.join(' or ')} — it has ${environments.map((e) => e.key).join(', ')}`,
      )
    }
  }
  const walking = environments.filter((e) => !wanted || wanted.includes(e.key))

  for (const environment of walking) {
    counts.environments += 1
    const env = environment.key
    const envPath = { project, env }

    // The listing, locale by locale, paged — asked to include every folder's `_index`,
    // because a folder holding nothing else has no other path to be found by.
    const views = new Map<string, DocumentView>()
    const at = (key: string, locale: string) => `${key}\n${locale}`
    for (const locale of projectView.locales) {
      for (let cursor: string | null = null; ;) {
        const page: DocumentPage = must(
          await api.GET('/api/v1/projects/{project}/envs/{env}/documents', {
            params: {
              path: envPath,
              query: { locale, limit: PAGE, includeIndex: 'true', ...(cursor ? { cursor } : {}) },
            },
          }),
        )
        for (const view of page.items) views.set(at(view.key, view.locale), view)
        cursor = page.nextCursor
        if (!cursor) break
      }
    }

    // What the listing does not answer: every component by name — and, against a CMS
    // older than the `includeIndex` flag, the `_index` of each folder a key implies.
    const schemas = must(
      await api.GET('/api/v1/projects/{project}/envs/{env}/schemas', { params: { path: envPath } }),
    )
    const byKey: Array<{ key: string; locale: string }> = []
    for (const key of [
      // The root's own settings document. No key implies it — `foldersOf` yields a
      // folder only for a key with a slash in it — so it is named outright, and the
      // 404-tolerant fetch below is what a project without one answers with.
      INDEX,
      ...foldersOf([...views.values()].map((v) => v.key)).map((folder) => `${folder}/${INDEX}`),
      ...schemas.items.map((schema) => `_schemas/${schema.name}`),
    ]) {
      for (const locale of projectView.locales) {
        if (!views.has(at(key, locale))) byKey.push({ key, locale })
      }
    }
    for (const view of await pool(byKey, options.concurrency, async ({ key, locale }) =>
      orMissing(
        await api.GET('/api/v1/projects/{project}/envs/{env}/documents/{key}', {
          params: { path: { ...envPath, key }, query: { locale } },
          pathSerializer: keyPath,
        }),
      ),
    )) {
      if (view) views.set(at(view.key, view.locale), view)
    }

    // Then the history of each, with bodies. Sorted, so two backups of the same
    // project write the same archive.
    const documents = [...views.values()].sort((a, b) =>
      a.key === b.key ? (a.locale < b.locale ? -1 : 1) : a.key < b.key ? -1 : 1,
    )
    let done = 0
    const versionCounts = await pool(documents, options.concurrency, async (view) => {
      const versions: Array<VersionView & { body: unknown }> = []
      for (let cursor: string | null = null; ;) {
        const page: VersionPage = must(
          await api.GET('/api/v1/projects/{project}/envs/{env}/versions/{key}', {
            params: {
              path: { ...envPath, key: view.key },
              query: {
                locale: view.locale,
                bodies: '1',
                limit: PAGE,
                ...(cursor ? { cursor } : {}),
              },
            },
            pathSerializer: keyPath,
          }),
        )
        versions.push(...page.items.map(archivedVersion))
        cursor = page.nextCursor
        if (!cursor) break
      }
      const archived: ArchivedDocument = {
        document: view,
        published: view.publishedVersion,
        versions,
      }
      await writer.file(documentPath(env, view.key, view.locale), json(archived))
      if (++done % 50 === 0) say(`${env}: ${done} documents`)
      return versions.length
    })
    counts.documents += documents.length
    counts.versions += versionCounts.reduce((total, n) => total + n, 0)
    say(
      `${env}: ${documents.length} documents, ${versionCounts.reduce((total, n) => total + n, 0)} versions`,
    )
  }

  // The files. `url` is a signed, expiring value on a private asset and never archived.
  const assets: AssetView[] = []
  for (let cursor: string | null = null; ;) {
    const page: AssetPage = must(
      await api.GET('/api/v1/projects/{project}/assets', {
        params: { path, query: { limit: PAGE, ...(cursor ? { cursor } : {}) } },
      }),
    )
    assets.push(...page.items)
    cursor = page.nextCursor
    if (!cursor) break
  }
  assets.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  // Each id becomes a path inside the archive, so it is measured before it is one.
  for (const asset of assets) requireAssetId(asset.id, `${project}'s asset list`)
  counts.assets = assets.length
  await writer.file('assets/index.json', json(assets.map(withoutUrl)))
  if (options.assets) {
    const sizes = await pool(assets, options.concurrency, async (asset) => {
      // No credential goes on this: a public file's URL is plain and a private
      // file's is already signed (spec §8.2).
      const response = await io.fetch(asset.url)
      if (!response.ok) {
        throw new CliError(
          `The bytes of ${asset.name} (${asset.id}) answered ${response.status} — the backup was stopped`,
        )
      }
      const bytes = new Uint8Array(await response.arrayBuffer())
      const digest = createHash('sha256').update(bytes).digest('hex')
      if (digest !== asset.sha256) {
        throw new CliError(
          `The bytes of ${asset.name} (${asset.id}) hash to ${digest}, not the ${asset.sha256} the API answered — the backup was stopped`,
        )
      }
      await writer.file(`assets/${asset.id}`, bytes)
      return bytes.length
    })
    counts.bytes = sizes.reduce((total, n) => total + n, 0)
  }

  // Keys and members are not this tool's to hold. The CLI operates the data of a
  // project it is pointed at; who may open it and with what credential is decided on
  // the dashboard, so an archive carries neither list — and says so in `skipped`,
  // where a reader looking for `keys.json` will find out why there is none.
  skipped.push(
    { what: 'keys', reason: 'API keys are managed on the dashboard and are not exported.' },
    { what: 'members', reason: 'Members are managed on the dashboard and are not exported.' },
  )

  const manifest: Manifest = {
    format: 1,
    cli: io.version,
    apiUrl,
    project,
    createdAt: io.now().toISOString(),
    counts,
    skipped,
  }
  await writer.finish(manifest)
  return manifest
}
