import { readFileSync } from 'node:fs'
import { must, type Api } from '../api/client.js'
import { ApiError, CliError, DecisionError } from '../api/errors.js'
import type { components } from '../api/schema.js'
import type { SyncScope } from '../config.js'
import type { DiffEntry, DiffReport } from './diff.js'
import {
  contentHash,
  localFile,
  metaState,
  normaliseMeta,
  readMeta,
  type DocType,
  type Meta,
} from './layout.js'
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
  /**
   * Whether to send the sidecar as the document's *whole* metadata state, clearing
   * values included, rather than only the fields it names.
   *
   * The API reads an absent field as "leave it as it is" on purpose, so that a CLI
   * pushing bodies never wipes a title somebody set in the dashboard. That protection
   * is exactly wrong once the sidecar itself has changed: a field the person deleted
   * from it has to be cleared, and only a complete statement can say so.
   */
  fullMeta?: boolean
  /**
   * The schema the lock last recorded: the only way to tell a sidecar that *dropped*
   * a schema (send `schema: null`, which clears it) from one that never named one
   * (send nothing — see `fullState`).
   */
  lockSchema?: string | null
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
    ...(entry.metaChanged ? { fullMeta: true, lockSchema: entry.lock?.meta?.schema ?? null } : {}),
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
        // The lock knew it and the working copy no longer holds it: a local deletion.
        // `diff` has already split off the case where the lock knew nothing, which is
        // the server's own document and is never deleted from here.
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
      case 'unchanged':
        // The body has not moved but the sidecar has. The CMS hashes only the body,
        // so this is the one change a hash comparison cannot see; sending the same
        // body with the changed fields is what gets it to the server.
        if (entry.metaChanged) out.upserts.push(upsertOf(entry, contentDir, options.force))
        else out.skipped.push(entry)
        break
      default:
        out.skipped.push(entry)
    }
  }
  out.upserts.sort((a, b) => a.key.localeCompare(b.key) || a.locale.localeCompare(b.locale))
  out.deletions.sort((a, b) => a.key.localeCompare(b.key) || a.locale.localeCompare(b.locale))
  return out
}

/** What was recorded before a batch failed, so a caller can still write the lock. */
export interface PartialLock {
  partialLock?: Lock
}

/** One line per document the server has moved past, for a decision the person makes. */
function baseMismatch(
  conflicts: { key: string; locale: string; remoteVersion: number | null }[],
  where: string,
): DecisionError {
  const lines = conflicts.map(
    (c) =>
      `  ${c.key} (${c.locale}): server is at ${c.remoteVersion === null ? 'no version' : `v${c.remoteVersion}`}`,
  )
  return new DecisionError(
    [
      `${where} was refused: the server has moved past the base it named, and none of it was applied.`,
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

/**
 * Only what this sidecar actually sets.
 *
 * A body-only push must never clear metadata: the API reads an absent field as
 * "leave it as it is", which is what keeps a `quillet push` of a Markdown edit from
 * wiping a title somebody set in the dashboard. A sidecar that spells a default out
 * — `"title": null`, `"tags": []` — says nothing this push has any claim to say, so
 * `metaState` collapses it and the field is left off the wire.
 */
function partialState(u: PlannedUpsert) {
  const state = metaState(u.meta)
  return {
    ...(state.title !== null ? { title: state.title } : {}),
    ...(state.order !== 0 ? { order: state.order } : {}),
    ...(state.tags.length ? { tags: state.tags } : {}),
    ...(state.schema !== null ? { schema: state.schema } : {}),
    ...(state.searchable !== null ? { searchable: state.searchable } : {}),
  }
}

/**
 * The sidecar as the document's whole metadata state: every field it no longer names
 * sent at the value that clears it.
 *
 * `schema` is the exception. `schema: null` on a document that is bound — by its own
 * row, by its folder's default, by its default-locale base — is refused 422 with
 * `This document is bound to \`<name>\`; delete it to write a body without one.`
 * (`assertStaysBound`). A checkout that never recorded a schema has no opinion about
 * that binding, so it says nothing: `null` goes out only when the lock held a schema
 * and the sidecar has since let go of it, which is a person clearing it on purpose.
 */
function fullState(u: PlannedUpsert) {
  const { schema, ...rest } = metaState(u.meta)
  if (schema === null && (u.lockSchema ?? null) === null) return rest
  return { ...rest, schema }
}

function documentBody(u: PlannedUpsert) {
  const fields = u.fullMeta ? fullState(u) : partialState(u)
  return {
    key: u.key,
    locale: u.locale,
    type: u.type,
    content: u.content,
    ...fields,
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
  /**
   * Called with the whole lock after every batch the server accepted. Each
   * `sync/bulk` call is its own transaction, so a push that fails on its third
   * batch has really written the first two; a caller that does not persist here
   * would forget them and push them all over again.
   */
  onBatch?: (lock: Lock) => void,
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
  const meta = new Map(planned.upserts.map((u) => [lockKey(u.key, u.locale), u.meta]))
  const results: BulkResult[] = []
  const next: Lock = { ...lock }
  const sending = batches.filter((b) => b.documents.length || b.deletions.length)
  let sent = 0
  for (const batch of sending) {
    sent += 1
    const where = sending.length === 1 ? 'The push' : `Batch ${sent} of ${sending.length}`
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
    } catch (cause) {
      const err: Error & PartialLock =
        cause instanceof ApiError && cause.code === 'base_mismatch'
          ? baseMismatch(
              (cause.details.conflicts ?? []) as {
                key: string
                locale: string
                remoteVersion: number | null
              }[],
              where,
            )
          : (cause as Error)
      // Whatever the earlier batches committed is real and already recorded.
      if (sent > 1) {
        err.partialLock = next
        err.message = `${err.message}\nThe ${sent - 1} batch${sent === 2 ? '' : 'es'} before it went through and ${sent === 2 ? 'is' : 'are'} recorded in the lock.`
      }
      throw err
    }
    for (const result of answer.results) {
      results.push(result)
      const id = lockKey(result.key, result.locale)
      if (result.status === 'deleted' || result.status === 'not-found') {
        delete next[id]
      } else if (typeof result.version === 'number') {
        const fields = normaliseMeta(meta.get(id) ?? null)
        next[id] = {
          version: result.version,
          hash: contentHash(content.get(id)),
          ...(fields ? { meta: fields } : {}),
        }
      }
    }
    onBatch?.({ ...next })
  }
  return { results, lock: next }
}
