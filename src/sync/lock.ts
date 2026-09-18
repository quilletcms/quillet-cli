import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { CliError } from '../api/errors.js'

/** What the last successful sync left behind for one document in one locale. */
export interface LockEntry {
  version: number
  hash: string
}

/** Every document this checkout manages, keyed by `${key}\t${locale}`. */
export type Lock = Record<string, LockEntry>

/** Committed beside the config, so a diff of it in a pull request reads (spec §7.3). */
export const LOCK_FILE = 'quillet.lock'

/** A tab, because neither a key nor a locale may hold one. */
export function lockKey(key: string, locale: string): string {
  return `${key}\t${locale}`
}

/** The lock in `dir`, or an empty one. A file that is not a lock is refused by name. */
export function readLock(dir: string): Lock {
  const path = join(dir, LOCK_FILE)
  if (!existsSync(path)) return {}
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'))
  } catch (cause) {
    throw new CliError(`${path} is not valid JSON: ${(cause as Error).message}`)
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CliError(`${path} must hold one object of key+locale entries`)
  }
  const lock: Lock = {}
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    const entry = value as Partial<LockEntry>
    if (!entry || typeof entry.version !== 'number' || typeof entry.hash !== 'string') {
      throw new CliError(`${path} has an entry for ${id} without a version and a hash`)
    }
    lock[id] = { version: entry.version, hash: entry.hash }
  }
  return lock
}

/** Writes the lock sorted, so its order is the content's rather than the sync's. */
export function writeLock(dir: string, lock: Lock): void {
  mkdirSync(dir, { recursive: true })
  const sorted = Object.keys(lock)
    .sort()
    .map((id) => [id, lock[id]] as const)
  writeFileSync(join(dir, LOCK_FILE), JSON.stringify(Object.fromEntries(sorted), null, 2) + '\n')
}
