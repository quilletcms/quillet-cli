import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { CliError, UsageError } from './api/errors.js'
import type { Io } from './io.js'

export interface Credential {
  keyId: string
  secret: string
}

type Stored = Credential & { savedAt: string }

/** `~/.quillet/credentials`, with `QUILLET_HOME` already folded into `io.home`. */
export const storePath = (io: Pick<Io, 'home'>) => join(io.home, '.quillet', 'credentials')

export function readStore(io: Pick<Io, 'home'>): Record<string, Stored> {
  const path = storePath(io)
  if (!existsSync(path)) return {}
  if (process.platform !== 'win32' && (statSync(path).mode & 0o077) !== 0) {
    throw new CliError(`${path} is readable by others. Run: chmod 600 ${path}`)
  }
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as Record<string, Stored>
  } catch {
    throw new CliError(`${path} is not valid JSON. Delete it and run quillet login again.`)
  }
}

export function writeStore(io: Pick<Io, 'home' | 'now'>, store: Record<string, Stored>): void {
  const path = storePath(io)
  mkdirSync(join(io.home, '.quillet'), { recursive: true, mode: 0o700 })
  writeFileSync(path, JSON.stringify(store, null, 2) + '\n', { mode: 0o600 })
  // `mode` above only applies to a file being created: a store that was once
  // 0644 would stay readable, and the next read would refuse it.
  if (process.platform !== 'win32') chmodSync(path, 0o600)
}

export function parseKey(text: string): Credential {
  const at = text.indexOf(':')
  if (at <= 0 || at === text.length - 1) throw new UsageError('A key is written keyId:secret.')
  return { keyId: text.slice(0, at), secret: text.slice(at + 1) }
}

/** `--key`, then QUILLET_MANAGEMENT_KEY, then the store entry for this API URL. */
export function resolveCredential(
  io: Pick<Io, 'home' | 'env'>,
  apiUrl: string,
  flagKey?: string,
): Credential | null {
  if (flagKey) return parseKey(flagKey)
  if (io.env.QUILLET_MANAGEMENT_KEY) return parseKey(io.env.QUILLET_MANAGEMENT_KEY)
  const entry = readStore(io)[apiUrl.replace(/\/+$/, '')]
  return entry ? { keyId: entry.keyId, secret: entry.secret } : null
}
