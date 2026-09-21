import { must, type Api } from '../api/client.js'
import { CliError } from '../api/errors.js'
import type { components, paths } from '../api/schema.js'
import type { Io } from '../io.js'
import {
  documentPath,
  requireAssetId,
  type ArchiveReader,
  type ArchivedDocument,
  type AssetView,
  type EnvironmentView,
  type FolderView,
  type ProjectView,
} from './archive.js'

type AssetPage = components['schemas']['AssetPage']
type FolderList = components['schemas']['FolderList']
type BulkBody = NonNullable<
  paths['/api/v1/projects/{project}/envs/{env}/sync/bulk']['post']['requestBody']
>['content']['application/json']
type BulkDocument = NonNullable<BulkBody['documents']>[number]

/** One archived file and what the target project will do with it. */
export interface PlannedAsset {
  id: string
  name: string
  sha256: string
  action: 'reuse' | 'upload'
  existingId?: string
}

export interface PlannedDocument {
  /** The environment of the *archive* the document was taken from. */
  env: string
  key: string
  locale: string
  /** The newest archived version, whose body is the one pushed. */
  version: number
  published: boolean
}

export interface RestorePlan {
  assets: PlannedAsset[]
  documents: PlannedDocument[]
  /** The `/`-separated folder name paths the uploads need, deepest last. */
  folders: string[]
}

export interface RestoreCounts {
  uploaded: number
  reused: number
  created: number
  updated: number
  unchanged: number
  published: number
  /** Asset URLs in a body that named a file this restore could not point anywhere. */
  unresolved: number
}

/** `sync/bulk` takes 500 documents at a time (spec §7.5); `publish` takes 200 (§6). */
const BULK = 500
const PUBLISH = 200
const PAGE = '100'

/** The sentence a restore prints before it does anything (spec §8.3). */
export const LOSSY =
  'Version history and timestamps are not restored by this command, and every file is ' +
  'given a new asset id; the asset URLs in Markdown bodies are rewritten to those ids ' +
  "and to this project's slug."

/**
 * An asset as a body's text names one: `/d/v1/<slug>/assets/<id>`, with any origin in
 * front of it and any query behind — the delivery route of `openapi.json`, whose id is
 * the 26-character base32 of `archive.ts`. The origin is optional because a Markdown
 * body written against this CMS carries the relative form, and the absolute one only
 * from before it did.
 *
 * Every part is a character class that cannot cross the separator after it, so the
 * match walks the string once per starting point and no input makes it backtrack.
 */
const ASSET_URL =
  /(?:https?:\/\/[^\s/"'<>]+)?\/d\/v1\/([A-Za-z0-9][A-Za-z0-9._-]*)\/assets\/([a-z2-7]{26})(?![a-z2-7])/g

/** The slug a body's asset URLs carry, and the one they should carry after a restore. */
export interface AssetSlugs {
  /**
   * The archive's own project slug, or `null` for an archive that records none — one
   * written before `project.json` carried it. A URL naming any other project is left
   * alone; when the archive's slug is unknown there is nothing to tell the two apart,
   * so every URL keeps the slug it has and only its id is rewritten.
   */
  from: string | null
  /** The slug of the project being restored into. */
  into: string
}

/**
 * One string with every asset URL of `slugs.from` pointed at the file the target holds,
 * always in the relative form, and the count of the ones that could not be: an id the
 * restore did not re-upload is left exactly as it was rather than pointed at nothing.
 * The query string is never part of the match, so it survives untouched.
 */
export function rewriteAssetUrls(
  body: string,
  map: Map<string, string>,
  slugs: AssetSlugs,
): { body: string; unresolved: number } {
  let unresolved = 0
  const rewritten = body.replace(ASSET_URL, (whole, slug: string, id: string) => {
    if (slugs.from !== null && slug !== slugs.from) return whole
    const held = map.get(id)
    if (held === undefined) {
      unresolved += 1
      return whole
    }
    return `/d/v1/${slugs.from === null ? slug : slugs.into}/assets/${held}`
  })
  return { body: rewritten, unresolved }
}

/**
 * The body a restore pushes: every `{ "$asset": "<old>" }`, at any depth, pointed at the
 * id the target holds, and every asset URL in every string it carries rewritten the same
 * way. A `md` or `text` document is a string body and that is what the URLs are there
 * for, but a string inside a JSON body names the same file by the same route, so both
 * are walked.
 */
export function rewriteBody(
  body: unknown,
  map: Map<string, string>,
  slugs: AssetSlugs,
): { body: unknown; unresolved: number } {
  let unresolved = 0
  const walk = (value: unknown): unknown => {
    if (typeof value === 'string') {
      const rewritten = rewriteAssetUrls(value, map, slugs)
      unresolved += rewritten.unresolved
      return rewritten.body
    }
    if (Array.isArray(value)) return value.map(walk)
    if (value && typeof value === 'object') {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([key, inner]) =>
          key === '$asset' && typeof inner === 'string'
            ? [key, map.get(inner) ?? inner]
            : [key, walk(inner)],
        ),
      )
    }
    return value
  }
  return { body: walk(body), unresolved }
}

/** `id → 'media/photos'` for a flat list of folders carrying their parents. */
export function folderPaths(folders: FolderView[]): Map<string, string> {
  const byId = new Map(folders.map((folder) => [folder.id, folder]))
  const paths = new Map<string, string>()
  const pathOf = (id: string, seen: Set<string>): string => {
    const found = paths.get(id)
    if (found !== undefined) return found
    const folder = byId.get(id)
    if (!folder || seen.has(id)) return ''
    seen.add(id)
    const parent = folder.parentId ? pathOf(folder.parentId, seen) : ''
    const path = parent ? `${parent}/${folder.name}` : folder.name
    paths.set(id, path)
    return path
  }
  for (const folder of byId.keys()) pathOf(folder, new Set())
  return paths
}

/** Every environment the archive holds a documents directory for, sorted. */
export async function archiveEnvs(reader: ArchiveReader): Promise<string[]> {
  return [
    ...new Set((await reader.list('envs/')).map((path) => path.split('/')[1]).filter(Boolean)),
  ].sort()
}

/**
 * The archive holds one directory of documents per environment; a restore into a
 * named target writes one. The target's key names the environment to take when the
 * archive has it — restoring `main` into `main` — and the archive's default
 * environment otherwise.
 */
export async function archiveEnvFor(env: string, reader: ArchiveReader): Promise<string> {
  const present = await archiveEnvs(reader)
  if (present.includes(env)) return env
  const environments = await reader
    .json<EnvironmentView[]>('environments.json')
    .catch(() => [] as EnvironmentView[])
  const fallback =
    environments.find((e) => e.isDefault && present.includes(e.key))?.key ?? present[0]
  if (!fallback) throw new CliError('The archive holds no environment to restore.')
  return fallback
}

async function targetAssets(api: Api, project: string): Promise<AssetView[]> {
  const assets: AssetView[] = []
  for (let cursor: string | null = null; ;) {
    const page: AssetPage = must(
      await api.GET('/api/v1/projects/{project}/assets', {
        params: { path: { project }, query: { limit: PAGE, ...(cursor ? { cursor } : {}) } },
      }),
    )
    assets.push(...page.items)
    cursor = page.nextCursor
    if (!cursor) break
  }
  return assets
}

/**
 * What a restore would do: which files the target already holds by `sha256`, which
 * folders the uploads need, and which documents would be written (spec §8.3).
 */
export async function planRestore(
  api: Api,
  project: string,
  env: string,
  reader: ArchiveReader,
): Promise<RestorePlan> {
  const archived = await reader.json<AssetView[]>('assets/index.json')
  // Before anything is read by id: an archived id becomes `assets/<id>` on the way
  // to the bytes, and an id that is not one has no business naming a file.
  for (const asset of archived) requireAssetId(asset.id, "the archive's asset index")
  const held = new Map<string, string>()
  for (const asset of await targetAssets(api, project)) {
    if (!held.has(asset.sha256)) held.set(asset.sha256, asset.id)
  }
  const assets: PlannedAsset[] = archived.map((asset) => {
    const existingId = held.get(asset.sha256)
    return existingId
      ? { id: asset.id, name: asset.name, sha256: asset.sha256, action: 'reuse', existingId }
      : { id: asset.id, name: asset.name, sha256: asset.sha256, action: 'upload' }
  })

  const paths = folderPaths(await reader.json<FolderView[]>('folders.json'))
  const uploading = new Set(assets.filter((a) => a.action === 'upload').map((a) => a.id))
  const folders = [
    ...new Set(
      archived
        .filter((asset) => uploading.has(asset.id) && asset.folderId)
        .map((asset) => paths.get(asset.folderId as string) ?? ''),
    ),
  ]
    .filter(Boolean)
    .sort()

  const from = await archiveEnvFor(env, reader)
  const documents: PlannedDocument[] = []
  for (const path of await reader.list(`envs/${from}/documents/`)) {
    const archivedDocument = await reader.json<ArchivedDocument>(path)
    const newest = archivedDocument.versions[0]
    // Nothing to write without a body: a history that was never archived is not a restore.
    if (!newest) continue
    documents.push({
      env: from,
      key: archivedDocument.document.key,
      locale: archivedDocument.document.locale,
      version: newest.number,
      published: archivedDocument.published !== null,
    })
  }
  documents.sort((a, b) =>
    a.key === b.key ? (a.locale < b.locale ? -1 : 1) : a.key < b.key ? -1 : 1,
  )
  return { assets, documents, folders }
}

/** Creates each missing folder of each path under the target, and answers `path → id`. */
async function ensureFolders(
  api: Api,
  project: string,
  wanted: string[],
): Promise<Map<string, string>> {
  if (wanted.length === 0) return new Map()
  const list: FolderList = must(
    await api.GET('/api/v1/projects/{project}/folders', { params: { path: { project } } }),
  )
  const ids = new Map([...folderPaths(list.items)].map(([id, path]) => [path, id]))
  for (const path of wanted) {
    const segments = path.split('/')
    for (let i = 0; i < segments.length; i++) {
      const at = segments.slice(0, i + 1).join('/')
      if (ids.has(at)) continue
      const parent = i === 0 ? null : (ids.get(segments.slice(0, i).join('/')) ?? null)
      const made = must(
        await api.POST('/api/v1/projects/{project}/folders', {
          params: { path: { project } },
          body: { name: segments[i], parentId: parent },
        }),
      )
      ids.set(at, made.id)
    }
  }
  return ids
}

const batches = <T>(items: T[], size: number): T[][] => {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

/**
 * The lossy restore of spec §8.3: the newest body of each archived document, with its
 * asset pointers and asset URLs rewritten, pushed as a draft over whatever the target
 * holds. Version history, asset ids, folders' ids and timestamps are not recreated.
 *
 * `_io` is the world the interface hands every step of a restore; nothing here reaches
 * the network outside the typed client, so it is not read.
 */
export async function restoreAsDrafts(
  api: Api,
  _io: Pick<Io, 'fetch'>,
  project: string,
  env: string,
  reader: ArchiveReader,
  planned: RestorePlan,
  options: { publish: boolean; progress?: (line: string) => void },
): Promise<RestoreCounts> {
  const say = options.progress ?? (() => {})
  const counts: RestoreCounts = {
    uploaded: 0,
    reused: 0,
    created: 0,
    updated: 0,
    unchanged: 0,
    published: 0,
    unresolved: 0,
  }

  // 1. The folders the uploads go into, by name path.
  const folders = await ensureFolders(api, project, planned.folders)

  // 2. The files, one at a time, recording old id → new id for the bodies.
  const archived = new Map(
    (await reader.json<AssetView[]>('assets/index.json')).map((asset) => [asset.id, asset]),
  )
  const archivedFolders = folderPaths(await reader.json<FolderView[]>('folders.json'))
  const assetIds = new Map<string, string>()
  for (const plannedAsset of planned.assets) {
    if (plannedAsset.action === 'reuse') {
      assetIds.set(plannedAsset.id, plannedAsset.existingId as string)
      counts.reused += 1
      continue
    }
    const asset = archived.get(plannedAsset.id)
    if (!asset) throw new CliError(`The archive's index has no ${plannedAsset.id}`)
    const bytes = await reader.bytes(
      `assets/${requireAssetId(asset.id, "the archive's asset index")}`,
    )
    const form = new FormData()
    form.set('file', new Blob([bytes as BlobPart], { type: asset.mime }), asset.name)
    if (asset.alt) form.set('alt', asset.alt)
    form.set('visibility', asset.visibility)
    const folder = asset.folderId
      ? folders.get(archivedFolders.get(asset.folderId) ?? '')
      : undefined
    if (folder) form.set('folder', folder)
    const uploaded = must(
      await api.POST('/api/v1/projects/{project}/assets', {
        params: { path: { project } },
        body: form as unknown as { file: string },
        bodySerializer: (body) => body,
      }),
    )
    assetIds.set(asset.id, uploaded.id)
    counts.uploaded += 1
    say(`uploaded ${asset.name}`)
  }

  // 3. The documents. `_schemas/` first, in a batch of its own, so the bodies bound to
  // a component are measured against the component this same restore just wrote.
  //
  // A body's text names a file by URL — `/d/v1/<slug>/assets/<id>` — and both halves of
  // that move in a restore: the id, because the file was uploaded again, and the slug,
  // because the target is another project. The archive's own slug comes from the
  // `project.json` it wrote; an archive without one names no project to rewrite *from*,
  // and `rewriteBody` then leaves each URL's slug where it is. The target's own slug is
  // asked of the API rather than assumed from `project`, which may be an id.
  const from = (await reader.json<ProjectView>('project.json').catch(() => null))?.slug ?? null
  const into =
    (await api.GET('/api/v1/projects/{project}', { params: { path: { project } } })).data?.slug ??
    project
  const slugs: AssetSlugs = { from, into }
  const entries: BulkDocument[] = []
  const manifest = await reader.manifest()
  for (const document of planned.documents) {
    const archivedDocument = await reader.json<ArchivedDocument>(
      documentPath(document.env, document.key, document.locale),
    )
    const view = archivedDocument.document
    const rewritten = rewriteBody(archivedDocument.versions[0].body, assetIds, slugs)
    entries.push({
      key: view.key,
      locale: view.locale,
      type: view.type,
      title: view.title,
      order: view.order,
      tags: view.tags,
      searchable: view.searchable,
      schema: view.schema,
      message: `Restored from backup ${manifest.createdAt}`,
      content: rewritten.body,
    })
    counts.unresolved += rewritten.unresolved
  }
  const components = entries.filter((entry) => entry.key.startsWith('_schemas/'))
  const rest = entries.filter((entry) => !entry.key.startsWith('_schemas/'))
  for (const batch of [...batches(components, BULK), ...batches(rest, BULK)]) {
    const answer = must(
      await api.POST('/api/v1/projects/{project}/envs/{env}/sync/bulk', {
        params: { path: { project, env } },
        // No `baseHash` and no `scope`: a restore overwrites whatever is there.
        body: { documents: batch },
      }),
    )
    for (const result of answer.results) {
      if (result.status === 'created') counts.created += 1
      else if (result.status === 'updated') counts.updated += 1
      else if (result.status === 'unchanged') counts.unchanged += 1
    }
    say(`pushed ${batch.length} documents`)
  }

  // 4. Exactly the documents whose archived `published` was not null.
  if (options.publish) {
    const live = planned.documents.filter((document) => document.published)
    for (const batch of batches(live, PUBLISH)) {
      const answer = must(
        await api.POST('/api/v1/projects/{project}/envs/{env}/publish', {
          params: { path: { project, env } },
          body: { documents: batch.map(({ key, locale }) => ({ key, locale })) },
        }),
      )
      // `unchanged` means it was already live, which is where the restore wanted it.
      counts.published += answer.results.filter((r) => r.status !== 'unpublished').length
      say(`published ${batch.length} documents`)
    }
  }
  return counts
}
