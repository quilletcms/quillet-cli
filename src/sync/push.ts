import { existsSync, readFileSync } from 'node:fs'
import { must, type Api } from '../api/client.js'
import { ApiError, CliError, DecisionError } from '../api/errors.js'
import type { components } from '../api/schema.js'
import type { SyncScope } from '../config.js'
import type { DiffEntry, DiffReport } from './diff.js'
import { contentHash, localFile, metaPathFor, type DocType, type Meta } from './layout.js'
import { lockKey, type Lock } from './lock.js'

export type BulkResult = components['schemas']['BulkResult']

/**
 * One document the push will write.
 *
 * `baseHash` has the three states the API reads (`sync/inputs.ts`): a hash is
 * "only if the server still holds this", `null` is "only if it holds nothing",
 * and `undefined` is "whatever is there, overwrite it" — which is what `--force`
 * sends. Collapsing the last two would make `--force` refuse every document that
 * already exists.
 */
export interface PlannedUpsert {
  key: string
  locale: string
  type: DocType
  content: unknown
  meta: Meta | null
  baseHash?: string | null
}

export interface PlannedDeletion {
  key: string
  locale: string
  baseHash?: string | null
}

/** What a push would do, before it does any of it. `--dry-run` prints exactly this. */
export interface PushPlan {
  upserts: PlannedUpsert[]
  deletions: PlannedDeletion[]
  conflicts: DiffEntry[]
  skipped: DiffEntry[]
}

/** At most this many documents and deletions in one `sync/bulk` call (spec §7.5). */
export const BATCH = 500

/** The reserved folder whose documents every other body may be measured against. */
const SCHEMAS = '_schemas/'

const META_KEYS = ['title', 'order', 'tags', 'schema', 'searchable'] as const

function readMeta(contentDir: string, key: string, locale: string): Meta | null {
  const path = metaPathFor(contentDir, key, locale)
  if (!existsSync(path)) return null
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'))
  } catch (cause) {
    throw new CliError(`${path} is not valid JSON: ${(cause as Error).message}`)
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CliError(`${path} must hold one object of document metadata`)
  }
  const object = raw as Record<string, unknown>
  const unknown = Object.keys(object).filter(
    (k) => !META_KEYS.includes(k as (typeof META_KEYS)[number]),
  )
  if (unknown.length) throw new CliError(`${path} has unknown keys: ${unknown.join(', ')}`)
  const meta: Meta = {}
  for (const k of META_KEYS)
    if (object[k] !== undefined) (meta as Record<string, unknown>)[k] = object[k]
  return Object.keys(meta).length ? meta : null
}

function upsertOf(entry: DiffEntry, contentDir: string, force: boolean): PlannedUpsert {
  const found = localFile(contentDir, entry.key, entry.locale)
  if (!found) {
    throw new CliError(
      `${entry.key} (${entry.locale}) is ${entry.status} but no file for it is in ${contentDir} — run quillet diff again`,
    )
  }
  const text = readFileSync(found.path, 'utf8')
  let content: unknown = text
  if (found.type === 'json') {
    try {
      content = JSON.parse(text)
    } catch (cause) {
      throw new CliError(`${found.path} is not valid JSON: ${(cause as Error).message}`)
    }
  }
  return {
    key: entry.key,
    locale: entry.locale,
    type: found.type,
    content,
    meta: readMeta(contentDir, entry.key, entry.locale),
    // `--force` names no base at all, so the server takes whatever is here (spec §7.5);
    // otherwise the lock's head, or `null` for a document that must not exist yet.
    ...(force ? {} : { baseHash: entry.lock?.hash ?? null }),
  }
}

/**
 * The CMS design §7.3 table, read as actions: what goes up, what is deleted, what
 * has to be decided, and what this push has no business touching.
 */
export function plan(
  report: DiffReport,
  contentDir: string,
  options: { allowDelete: boolean; force: boolean },
): PushPlan {
  const out: PushPlan = { upserts: [], deletions: [], conflicts: [], skipped: [] }
  for (const entry of report.entries) {
    switch (entry.status) {
      case 'local-change':
      case 'new-local':
        out.upserts.push(upsertOf(entry, contentDir, options.force))
        break
      case 'conflict':
        if (options.force) out.upserts.push(upsertOf(entry, contentDir, true))
        else out.conflicts.push(entry)
        break
      case 'missing-local':
        if (options.allowDelete) {
          out.deletions.push({
            key: entry.key,
            locale: entry.locale,
            // `null` on a deletion asserts there is nothing to delete, which is a
            // no-op the CLI never means: no lock head means no claim at all.
            ...(options.force || !entry.lock ? {} : { baseHash: entry.lock.hash }),
          })
        } else out.skipped.push(entry)
        break
      default:
        out.skipped.push(entry)
    }
  }
  out.upserts.sort((a, b) => a.key.localeCompare(b.key) || a.locale.localeCompare(b.locale))
  out.deletions.sort((a, b) => a.key.localeCompare(b.key) || a.locale.localeCompare(b.locale))
  return out
}

/** One line per document the server has moved past, for a decision the person makes. */
function baseMismatch(
  conflicts: { key: string; locale: string; remoteVersion: number | null }[],
): DecisionError {
  const lines = conflicts.map(
    (c) =>
      `  ${c.key} (${c.locale}): server is at ${c.remoteVersion === null ? 'no version' : `v${c.remoteVersion}`}`,
  )
  return new DecisionError(
    [
      'The server has moved past the base this push named. Nothing was applied.',
      ...lines,
      'Pull, resolve, and push again.',
    ].join('\n'),
  )
}

const chunk = <T>(items: T[], size: number): T[][] => {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

function documentBody(u: PlannedUpsert) {
  const meta = u.meta ?? {}
  return {
    key: u.key,
    locale: u.locale,
    type: u.type,
    content: u.content,
    ...(meta.title !== undefined ? { title: meta.title } : {}),
    ...(meta.order !== undefined ? { order: meta.order } : {}),
    ...(meta.tags !== undefined ? { tags: meta.tags } : {}),
    ...(meta.schema !== undefined ? { schema: meta.schema } : {}),
    ...(meta.searchable !== undefined ? { searchable: meta.searchable } : {}),
    ...(u.baseHash !== undefined ? { baseHash: u.baseHash } : {}),
  }
}

/**
 * Sends the plan. Components go first and alone: a body measured against a component
 * that is not there yet is refused, so `_schemas/` is always the batch before the rest.
 */
export async function push(
  api: Api,
  project: string,
  env: string,
  scope: SyncScope[],
  planned: PushPlan,
  lock: Lock,
): Promise<{ results: BulkResult[]; lock: Lock }> {
  if (planned.conflicts.length) {
    throw new DecisionError(
      [
        `${planned.conflicts.length} document${planned.conflicts.length === 1 ? '' : 's'} changed on both sides:`,
        ...planned.conflicts.map(
          (c) =>
            `  ${c.key} (${c.locale}): server is at ${c.remoteVersion === null ? 'no version' : `v${c.remoteVersion}`}`,
        ),
        'Pull first, or push with --force to take the local copy.',
      ].join('\n'),
    )
  }

  const schemas = planned.upserts.filter((u) => u.key.startsWith(SCHEMAS))
  const rest = planned.upserts.filter((u) => !u.key.startsWith(SCHEMAS))
  const batches: { documents: PlannedUpsert[]; deletions: PlannedDeletion[] }[] = [
    ...chunk(schemas, BATCH).map((documents) => ({ documents, deletions: [] })),
  ]
  const others: { documents: PlannedUpsert[]; deletions: PlannedDeletion[] }[] = []
  let room: PlannedUpsert[] = []
  for (const u of rest) {
    room.push(u)
    if (room.length === BATCH) {
      others.push({ documents: room, deletions: [] })
      room = []
    }
  }
  const deletions = [...planned.deletions]
  if (room.length || !others.length || deletions.length) {
    const take = deletions.splice(0, BATCH - room.length)
    if (room.length || take.length) others.push({ documents: room, deletions: take })
  }
  for (const group of chunk(deletions, BATCH)) others.push({ documents: [], deletions: group })
  batches.push(...others)

  const content = new Map(planned.upserts.map((u) => [lockKey(u.key, u.locale), u.content]))
  const results: BulkResult[] = []
  const next: Lock = { ...lock }
  for (const batch of batches) {
    if (!batch.documents.length && !batch.deletions.length) continue
    let answer
    try {
      answer = must(
        await api.POST('/api/v1/projects/{project}/envs/{env}/sync/bulk', {
          params: { path: { project, env } },
          body: {
            scope,
            documents: batch.documents.map(documentBody),
            deletions: batch.deletions.map((d) => ({
              key: d.key,
              locale: d.locale,
              ...(d.baseHash !== undefined ? { baseHash: d.baseHash } : {}),
            })),
          },
        }),
      )
    } catch (err) {
      if (err instanceof ApiError && err.code === 'base_mismatch') {
        throw baseMismatch(
          (err.details.conflicts ?? []) as {
            key: string
            locale: string
            remoteVersion: number | null
          }[],
        )
      }
      throw err
    }
    for (const result of answer.results) {
      results.push(result)
      const id = lockKey(result.key, result.locale)
      if (result.status === 'deleted' || result.status === 'not-found') {
        delete next[id]
      } else if (typeof result.version === 'number') {
        next[id] = { version: result.version, hash: contentHash(content.get(id)) }
      }
    }
  }
  return { results, lock: next }
}
