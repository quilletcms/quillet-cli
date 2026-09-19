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
}

/** `sync/bulk` takes 500 documents at a time (spec §7.5); `publish` takes 200 (§6). */
const BULK = 500
const PUBLISH = 200
const PAGE = '100'

/** The sentence a restore prints before it does anything (spec §8.3). */
export const LOSSY = 'Version history, asset ids and timestamps are not restored by this command.'

/** Every `{ "$asset": "<old>" }`, at any depth, pointed at the id the target holds. */
export function rewriteAssetPointers(body: unknown, map: Map<string, string>): unknown {
  if (Array.isArray(body)) return body.map((value) => rewriteAssetPointers(value, map))
  if (body && typeof body === 'object') {
    return Object.fromEntries(
      Object.entries(body as Record<string, unknown>).map(([key, value]) =>
        key === '$asset' && typeof value === 'string'
          ? [key, map.get(value) ?? value]
          : [key, rewriteAssetPointers(value, map)],
      ),
    )
  }
  return body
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
 * asset pointers rewritten, pushed as a draft over whatever the target holds. Version
 * history, asset ids, folders' ids and timestamps are not recreated.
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
  const entries: BulkDocument[] = []
  const manifest = await reader.manifest()
  for (const document of planned.documents) {
    const archivedDocument = await reader.json<ArchivedDocument>(
      documentPath(document.env, document.key, document.locale),
    )
    const view = archivedDocument.document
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
      content: rewriteAssetPointers(archivedDocument.versions[0].body, assetIds),
    })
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
