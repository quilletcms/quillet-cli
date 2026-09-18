import { must, type Api } from '../api/client.js'
import type { SyncScope } from '../config.js'
import { contentHash, inScope, readBody, scanLocal } from './layout.js'
import { lockKey, type Lock, type LockEntry } from './lock.js'

/** The six standings of the CMS design §7.3 table. */
export type Verdict =
  'unchanged' | 'local-change' | 'remote-change' | 'conflict' | 'new-local' | 'missing-local'

export const VERDICTS: Verdict[] = [
  'unchanged',
  'local-change',
  'remote-change',
  'conflict',
  'new-local',
  'missing-local',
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
}

export interface DiffReport {
  entries: DiffEntry[]
  ignored: string[]
  counts: Record<Verdict, number>
}

/**
 * The three-way comparison: the working copy, the lock and the server. The server
 * decides every verdict — the CLI only says what it holds and what it last agreed to.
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
  const documents = docs.map((d) => {
    const entry = lock[lockKey(d.key, d.locale)]
    return {
      key: d.key,
      locale: d.locale,
      hash: localHash.get(lockKey(d.key, d.locale)) as string,
      ...(entry ? { lockHash: entry.hash, lockVersion: entry.version } : {}),
    }
  })
  // A document the lock knows and the working copy no longer holds is still sent, or
  // the server has nothing to answer `missing-local` about (CMS design §7.3).
  for (const [id, entry] of Object.entries(lock)) {
    const [key, locale] = id.split('\t')
    if (localHash.has(id) || !inScope(key, locale, scope)) continue
    documents.push({
      key,
      locale,
      hash: entry.hash,
      lockHash: entry.hash,
      lockVersion: entry.version,
    })
  }
  documents.sort((a, b) => a.key.localeCompare(b.key) || a.locale.localeCompare(b.locale))

  const res = must(
    await api.POST('/api/v1/projects/{project}/envs/{env}/sync/diff', {
      params: { path: { project, env } },
      body: { scope, documents },
    }),
  )
  const entries: DiffEntry[] = res.results.map((r) => ({
    key: r.key,
    locale: r.locale,
    status: r.status,
    localHash: localHash.get(lockKey(r.key, r.locale)) ?? null,
    remoteVersion: r.remoteVersion,
    remoteHash: r.remoteHash,
    lock: lock[lockKey(r.key, r.locale)] ?? null,
  }))
  entries.sort((a, b) => a.key.localeCompare(b.key) || a.locale.localeCompare(b.locale))
  const counts = Object.fromEntries(
    VERDICTS.map((v) => [v, entries.filter((e) => e.status === v).length]),
  ) as Record<Verdict, number>
  return { entries, ignored, counts }
}
