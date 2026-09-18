import { must, type Api } from '../api/client.js'
import type { SyncScope } from '../config.js'
import {
  canonical,
  contentHash,
  metaState,
  readBody,
  readMeta,
  scanLocal,
  type Meta,
} from './layout.js'
import { lockKey, type Lock, type LockEntry } from './lock.js'

/**
 * The six standings the API answers with, and one the CLI derives.
 *
 * `remote-new` is not a wire verdict. The API answers `missing-local` for every
 * document it holds that the request did not mention, which is two different
 * situations: one this checkout synced and someone then deleted locally, and one
 * that was created on the server and this checkout has never seen. Only the lock
 * tells them apart, and only the CLI has the lock — so the split happens here.
 */
export type Verdict =
  | 'unchanged'
  | 'local-change'
  | 'remote-change'
  | 'conflict'
  | 'new-local'
  | 'missing-local'
  | 'remote-new'

export const VERDICTS: Verdict[] = [
  'unchanged',
  'local-change',
  'remote-change',
  'conflict',
  'new-local',
  'missing-local',
  'remote-new',
]

/** One document's standing, with everything `push` and `pull` need to act on it. */
export interface DiffEntry {
  key: string
  locale: string
  status: Verdict
  localHash: string | null
  remoteVersion: number | null
  remoteHash: string | null
  lock: LockEntry | null
  /**
   * Whether the sidecar says something other than what the lock recorded. Outside
   * the content hash by the CMS's rule, so it is carried beside the verdict.
   */
  metaChanged: boolean
}

export interface DiffReport {
  entries: DiffEntry[]
  ignored: string[]
  counts: Record<Verdict, number>
}

/**
 * Two sidecars say the same thing when the complete state they describe is the same:
 * key order does not matter, and neither does spelling a default out or leaving it out.
 */
export const sameMeta = (a: Meta | null, b: Meta | null): boolean =>
  canonical(metaState(a)) === canonical(metaState(b))

/**
 * The three-way comparison: the working copy, the lock and the server.
 *
 * The request carries exactly the files that exist locally, and the scope. That is
 * what makes the answer meaningful: the API reads "in the scope and not in this list"
 * as "the client does not have it", so a document the lock knows and the working copy
 * no longer holds must be left out for the server to report it at all.
 */
export async function diff(
  api: Api,
  project: string,
  env: string,
  contentDir: string,
  scope: SyncScope[],
  lock: Lock,
): Promise<DiffReport> {
  const { docs, ignored } = scanLocal(contentDir, scope)
  const localHash = new Map(docs.map((d) => [lockKey(d.key, d.locale), contentHash(readBody(d))]))
  const localMeta = new Map(
    docs.map((d) => [lockKey(d.key, d.locale), readMeta(contentDir, d.key, d.locale)]),
  )
  const documents = docs.map((d) => {
    const entry = lock[lockKey(d.key, d.locale)]
    return {
      key: d.key,
      locale: d.locale,
      hash: localHash.get(lockKey(d.key, d.locale)) as string,
      ...(entry ? { lockHash: entry.hash, lockVersion: entry.version } : {}),
    }
  })
  documents.sort((a, b) => a.key.localeCompare(b.key) || a.locale.localeCompare(b.locale))

  const res = must(
    await api.POST('/api/v1/projects/{project}/envs/{env}/sync/diff', {
      params: { path: { project, env } },
      body: { scope, documents },
    }),
  )
  const entries: DiffEntry[] = res.results.map((r) => {
    const id = lockKey(r.key, r.locale)
    const entry = lock[id] ?? null
    // `missing-local` with nothing in the lock is a document this checkout never
    // managed: it is the server's, not a deletion of ours, and must never be pushed
    // away. With a lock entry it is exactly what it says.
    const status: Verdict = r.status === 'missing-local' && !entry ? 'remote-new' : r.status
    return {
      key: r.key,
      locale: r.locale,
      status,
      localHash: localHash.get(id) ?? null,
      remoteVersion: r.remoteVersion,
      remoteHash: r.remoteHash,
      lock: entry,
      // Only ever a *change*: with nothing in the lock there is nothing to have
      // changed from, and calling a first sidecar a change would put a document the
      // server already holds into the push with a `baseHash: null` it cannot satisfy.
      metaChanged:
        entry !== null &&
        localMeta.has(id) &&
        !sameMeta(localMeta.get(id) ?? null, entry.meta ?? null),
    }
  })
  entries.sort((a, b) => a.key.localeCompare(b.key) || a.locale.localeCompare(b.locale))
  const counts = Object.fromEntries(
    VERDICTS.map((v) => [v, entries.filter((e) => e.status === v).length]),
  ) as Record<Verdict, number>
  return { entries, ignored, counts }
}
