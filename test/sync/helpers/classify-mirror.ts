// Copied verbatim from quillet-cms/apps/api/src/sync/classify.ts, so this suite
// measures the CLI against the API's own rule rather than against a fake that
// was written to agree with it. Do not edit: re-copy when the CMS changes.

/**
 * The three-way comparison the CLI's `status`, `push` and `pull` are all made
 * of.
 *
 * Pure and dependency-free on purpose: it is the one rule in this API that
 * decides whether somebody's afternoon gets overwritten, and it has to be
 * readable and testable without a database, a request or a project.
 */

/** What the client knows about one file in its working copy. */
export type LocalEntry = {
  key: string
  locale: string
  /** The hash of the file on disk right now. */
  hash: string
  /** The hash recorded in `quillet.lock` at the last sync. */
  lockHash?: string
  /** The version recorded in `quillet.lock` at the last sync. */
  lockVersion?: number
}

/** What the server currently holds for one document. */
export type RemoteEntry = { key: string; locale: string; version: number; hash: string }

/** The complete set of answers a comparison can give. */
export const DIFF_STATUSES = [
  'unchanged',
  'local-change',
  'remote-change',
  'conflict',
  'new-local',
  'missing-local',
] as const

export type DiffStatus = (typeof DIFF_STATUSES)[number]

/**
 * Which way — if either — one document has moved since the last sync.
 *
 * The client sends three facts per document: the current file hash, and the
 * hash and version recorded in `quillet.lock` at the last sync. All three are
 * needed. Without `lockHash` an edited file is indistinguishable from an
 * untouched one, because "differs from the server" is also true of a file that
 * was already behind; without `lockVersion` a remote edit is invisible, because
 * a hash comparison cannot tell which side moved.
 *
 * The unsynced-but-present case is deliberately a conflict rather than a
 * guess. A file the lock has never seen and the server already has is exactly
 * the situation where the two histories are unrelated, and silently picking a
 * winner is how content gets lost.
 */
export function classify(local: LocalEntry | null, remote: RemoteEntry | null): DiffStatus {
  if (!remote) return 'new-local'
  if (!local) return 'missing-local'
  if (local.lockHash === undefined || local.lockVersion === undefined) {
    // Never synced, but the server has it: treat as a conflict rather than
    // guessing which side wins.
    return local.hash === remote.hash ? 'unchanged' : 'conflict'
  }
  const localChanged = local.hash !== local.lockHash
  const remoteChanged = remote.version !== local.lockVersion
  if (!localChanged && !remoteChanged) return 'unchanged'
  if (localChanged && !remoteChanged) return 'local-change'
  if (!localChanged && remoteChanged) return 'remote-change'
  return 'conflict'
}
