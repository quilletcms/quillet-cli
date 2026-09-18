import { rmSync } from 'node:fs'
import { must, type Api } from '../api/client.js'
import { CliError } from '../api/errors.js'
import type { components } from '../api/schema.js'
import type { SyncScope } from '../config.js'
import type { DiffEntry } from './diff.js'
import {
  contentHash,
  inScope,
  localFile,
  metaPathFor,
  readBody,
  scanLocal,
  writeDoc,
  type DocType,
  type Meta,
} from './layout.js'
import { lockKey, type Lock } from './lock.js'

type DocumentView = components['schemas']['DocumentView']

/** The reserved folder whose documents are the environment's components. */
const SCHEMAS = '_schemas/'

export interface PullReport {
  written: string[]
  kept: DiffEntry[]
  removed: string[]
  lock: Lock
}

/** One document, or `null` when the server does not have it in this locale. */
async function getDocument(
  api: Api,
  project: string,
  env: string,
  key: string,
  locale: string,
): Promise<DocumentView | null> {
  const result = await api.GET('/api/v1/projects/{project}/envs/{env}/documents/{key}', {
    params: { path: { project, env, key }, query: { locale } },
  })
  // A folder with no `_index`, or a component with no document of its own: not an error.
  if (result.response.status === 404) return null
  return must(result)
}

/** Every folder between `prefix` and `key`, slash-terminated, `prefix` included. */
function foldersUnder(prefix: string, key: string): string[] {
  const rest = key.slice(prefix.length).split('/')
  const folders = [prefix]
  for (let i = 0; i < rest.length - 1; i++)
    folders.push(prefix + rest.slice(0, i + 1).join('/') + '/')
  return folders
}

/** What the sidecar should say for this document: only what is the document's own. */
function metaOf(view: DocumentView): Meta | null {
  const meta: Meta = {}
  if (view.title !== null) meta.title = view.title
  if (view.order !== 0) meta.order = view.order
  if (view.tags.length) meta.tags = view.tags
  if (view.schema !== null) meta.schema = view.schema
  // An inherited `searchable` belongs to the folder's `_index`, not to this file.
  if (view.searchableSource === 'document') meta.searchable = view.searchable
  return Object.keys(meta).length ? meta : null
}

/**
 * Brings the working copy up to what the server holds, for the scope this repository
 * manages. Local work is never overwritten without `--force`, and the lock records the
 * server's own version and hash rather than anything computed here (spec §7.3, §7.6).
 */
export async function pull(
  api: Api,
  project: string,
  env: string,
  contentDir: string,
  scope: SyncScope[],
  locales: string[],
  lock: Lock,
  options: { force: boolean },
): Promise<PullReport> {
  const bodies = new Map<string, DocumentView>()
  const listed = new Map<string, DocumentView>()
  const wanted: Array<{ prefix: string; locale: string }> = []
  for (const entry of scope) {
    for (const locale of entry.locales ?? locales) wanted.push({ prefix: entry.prefix, locale })
  }

  for (const { prefix, locale } of wanted) {
    let cursor: string | undefined
    do {
      const page = must(
        await api.GET('/api/v1/projects/{project}/envs/{env}/documents', {
          params: {
            path: { project, env },
            query: { prefix, locale, ...(cursor ? { cursor } : {}) },
          },
        }),
      )
      for (const item of page.items) {
        if (inScope(item.key, item.locale, scope)) listed.set(lockKey(item.key, item.locale), item)
      }
      cursor = page.nextCursor ?? undefined
    } while (cursor)
  }

  /** Asks for one key by name and keeps it if the server has it. */
  const fetchByKey = async (key: string, locale: string) => {
    const id = lockKey(key, locale)
    if (listed.has(id) || bodies.has(id) || !inScope(key, locale, scope)) return
    const found = await getDocument(api, project, env, key, locale)
    if (found) bodies.set(id, found)
  }

  // A folder's own settings are not in the listing: every folder the listing implies,
  // and the prefix's own folder, is asked for by key (CMS design §7.2).
  for (const { prefix, locale } of wanted) {
    const folders = new Set<string>([prefix])
    for (const item of listed.values()) {
      if (item.locale === locale && item.key.startsWith(prefix)) {
        for (const folder of foldersUnder(prefix, item.key)) folders.add(folder)
      }
    }
    for (const folder of [...folders].sort()) await fetchByKey(`${folder}_index`, locale)
  }

  // Components are named by the schema list rather than by the document listing.
  const schemaScope = scope.find((entry) => entry.prefix === SCHEMAS)
  if (schemaScope) {
    const view = must(
      await api.GET('/api/v1/projects/{project}/envs/{env}/schemas', {
        params: { path: { project, env } },
      }),
    )
    for (const locale of schemaScope.locales ?? locales) {
      for (const item of view.items) await fetchByKey(`${SCHEMAS}${item.name}`, locale)
    }
  }

  for (const [id, item] of listed) {
    if (bodies.has(id)) continue
    const found = await getDocument(api, project, env, item.key, item.locale)
    if (found) bodies.set(id, found)
  }

  const written: string[] = []
  const kept: DiffEntry[] = []
  const removed: string[] = []
  const next: Lock = { ...lock }
  const ordered = [...bodies.values()].sort(
    (a, b) => a.key.localeCompare(b.key) || a.locale.localeCompare(b.locale),
  )

  for (const view of ordered) {
    const id = lockKey(view.key, view.locale)
    const entry = lock[id] ?? null
    const remoteHash = contentHash(view.content)
    // The hash rule: one function for the whole system, so a disagreement is a bug
    // somewhere and never something to write into a working copy.
    if (view.contentHash !== null && view.contentHash !== remoteHash) {
      throw new CliError(
        `${view.key} (${view.locale}): the server reports content hash ${view.contentHash} for a body that hashes to ${remoteHash}`,
      )
    }
    const found = localFile(contentDir, view.key, view.locale)
    const localHash = found
      ? contentHash(readBody({ ...found, key: view.key, locale: view.locale, metaPath: null }))
      : null
    const localChanged =
      localHash !== null && (entry ? localHash !== entry.hash : localHash !== remoteHash)
    if (localChanged && !options.force) {
      const remoteChanged = entry ? remoteHash !== entry.hash : true
      kept.push({
        key: view.key,
        locale: view.locale,
        status: remoteChanged ? 'conflict' : 'local-change',
        localHash,
        remoteVersion: view.version,
        remoteHash,
        lock: entry,
      })
      continue
    }
    written.push(
      writeDoc(contentDir, view.key, view.locale, view.type as DocType, view.content, metaOf(view)),
    )
    if (typeof view.version === 'number') next[id] = { version: view.version, hash: remoteHash }
  }

  // Everything the working copy holds that the server did not answer for.
  for (const doc of scanLocal(contentDir, scope).docs) {
    const id = lockKey(doc.key, doc.locale)
    if (bodies.has(id)) continue
    const entry = lock[id] ?? null
    const localHash = contentHash(readBody(doc))
    if (!entry) {
      // Never pushed: local work, not a deletion the server made. `--force` keeps it.
      kept.push({
        key: doc.key,
        locale: doc.locale,
        status: 'new-local',
        localHash,
        remoteVersion: null,
        remoteHash: null,
        lock: null,
      })
      continue
    }
    if (!options.force) {
      kept.push({
        key: doc.key,
        locale: doc.locale,
        status: 'remote-change',
        localHash,
        remoteVersion: null,
        remoteHash: null,
        lock: entry,
      })
      continue
    }
    rmSync(doc.path, { force: true })
    if (doc.metaPath) rmSync(doc.metaPath, { force: true })
    else rmSync(metaPathFor(contentDir, doc.key, doc.locale), { force: true })
    removed.push(doc.path)
    delete next[id]
  }

  kept.sort((a, b) => a.key.localeCompare(b.key) || a.locale.localeCompare(b.locale))
  return { written, kept, removed, lock: next }
}
