import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join, resolve } from 'node:path'
import { UsageError } from './api/errors.js'
import type { Io } from './io.js'
import { validPrefix } from './sync/layout.js'

/** One folder of the CMS this repository manages, as the CMS design §7.1 defines it. */
export interface SyncScope {
  prefix: string
  locales?: string[]
}

export interface SyncConfig {
  contentDir: string
  scope: SyncScope[]
}

export interface Config {
  apiUrl?: string
  project?: string
  env?: string
  locale?: string
  sync?: SyncConfig
  /** The file every value that came from a file came from, for error messages. */
  file: string | null
}

export interface ConfigFlags {
  apiUrl?: string
  project?: string
  env?: string
  locale?: string
}

/** The same names, in the same order, as the SDK's loader (SDK design §3). */
export const CONFIG_FILES = [
  '.quilletrc',
  '.quilletrc.json',
  'quillet.config.js',
  'quillet.config.mjs',
  'quillet.config.ts',
] as const

/** What the CLI and the SDK both read. */
const SHARED_KEYS = ['apiUrl', 'project', 'env', 'locale'] as const
/** Read by the SDK, ignored here: one file serves both tools. */
const SDK_ONLY_KEYS = new Set(['assets', 'cache', 'fallback', 'refs', 'retry', 'timeout'])
/** The API's own slug shape, for `project` and `env`. */
const SLUG = /^[a-z0-9][a-z0-9-]*$/
/**
 * Variables the file may not read. A `${QUILLET_MANAGEMENT_KEY}` anywhere in the
 * file would copy a credential into a value that is printed in error messages,
 * logged, or sent as `apiUrl`; credentials are read from the environment directly.
 */
const CREDENTIAL_VARS = new Set(['QUILLET_KEY_SECRET', 'QUILLET_KEY_ID', 'QUILLET_MANAGEMENT_KEY'])

/** `QUILLET_CONFIG`, else the first of `CONFIG_FILES` found walking up from `cwd`. */
export function findConfigFile(cwd: string, env: NodeJS.ProcessEnv): string | null {
  if (env.QUILLET_CONFIG) {
    const named = resolve(cwd, env.QUILLET_CONFIG)
    // Said plainly here, or the file would be reported as "not valid JSON".
    if (!existsSync(named)) {
      throw new UsageError(`QUILLET_CONFIG points at ${named}, which does not exist`)
    }
    return named
  }
  let dir = resolve(cwd)
  for (;;) {
    for (const name of CONFIG_FILES) {
      const candidate = join(dir, name)
      if (existsSync(candidate)) return candidate
    }
    const parent = dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

function substitute(value: unknown, env: NodeJS.ProcessEnv, file: string): unknown {
  if (typeof value === 'string') {
    return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name: string) => {
      if (CREDENTIAL_VARS.has(name)) {
        throw new UsageError(
          `\${${name}} in ${file} is refused — credentials are read from the environment directly and may not be substituted into the file`,
        )
      }
      const found = env[name]
      if (found === undefined) throw new UsageError(`\${${name}} in ${file} is not set`)
      return found
    })
  }
  if (Array.isArray(value)) return value.map((v) => substitute(v, env, file))
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [
        k,
        substitute(v, env, file),
      ]),
    )
  }
  return value
}

function readSync(raw: unknown, file: string): SyncConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new UsageError(`sync in ${file} must be an object`)
  }
  const { contentDir = 'content', scope, ...rest } = raw as Record<string, unknown>
  const unknown = Object.keys(rest)
  if (unknown.length) {
    throw new UsageError(`sync in ${file} has unknown keys: ${unknown.join(', ')}`)
  }
  if (typeof contentDir !== 'string' || !contentDir) {
    throw new UsageError(`sync.contentDir in ${file} must be a path`)
  }
  if (!Array.isArray(scope) || scope.length === 0) {
    throw new UsageError(`sync.scope in ${file} must list at least one { prefix } to manage`)
  }
  const scopes = scope.map((entry, i) => {
    const e = entry as Record<string, unknown>
    // One predicate for the whole tool: `init` refuses a prefix before it writes it
    // and the loader refuses one after, so a repository can never hold a scope that
    // only one of them accepts. It is the CMS's own key grammar, `_schemas/`,
    // `_singletons/` and `_lakes/` included.
    if (!e || typeof e.prefix !== 'string' || !validPrefix(e.prefix)) {
      throw new UsageError(
        `sync.scope[${i}].prefix in ${file} must be a folder path ending in /, like docs/`,
      )
    }
    if (
      e.locales !== undefined &&
      (!Array.isArray(e.locales) || !e.locales.every((l) => typeof l === 'string'))
    ) {
      throw new UsageError(`sync.scope[${i}].locales in ${file} must be a list of locales`)
    }
    return { prefix: e.prefix, ...(e.locales ? { locales: e.locales as string[] } : {}) }
  })
  return { contentDir, scope: scopes }
}

/** Reads one config file: JSON, or a module's default export. Credentials in it are refused. */
export function readConfigFile(path: string, env: NodeJS.ProcessEnv): Partial<Config> {
  const file = resolve(path)
  let raw: unknown
  if (basename(file).startsWith('.quilletrc')) {
    try {
      raw = JSON.parse(readFileSync(file, 'utf8'))
    } catch (cause) {
      throw new UsageError(`${file} is not valid JSON: ${(cause as Error).message}`)
    }
  } else {
    try {
      const loaded: unknown = createRequire(file)(file)
      raw = (loaded as { default?: unknown }).default ?? loaded
    } catch (cause) {
      throw new UsageError(`${file} could not be loaded: ${(cause as Error).message}`)
    }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new UsageError(`${file} must hold one object`)
  }
  // The SDK's own settings are set aside before `${VAR}` is substituted: a variable
  // named only inside one of them may exist only where the site runs, so the CLI
  // never looks it up. The unknown-key check below still sees every raw key.
  const rawKeys = Object.keys(raw)
  const object = substitute(
    Object.fromEntries(Object.entries(raw).filter(([k]) => !SDK_ONLY_KEYS.has(k))),
    env,
    file,
  ) as Record<string, unknown>
  if ('key' in object) {
    throw new UsageError(
      `A key belongs in QUILLET_MANAGEMENT_KEY, not in ${basename(file)} — run quillet login, or set that variable`,
    )
  }
  const unknown = rawKeys.filter(
    (k) =>
      !SHARED_KEYS.includes(k as (typeof SHARED_KEYS)[number]) &&
      k !== 'sync' &&
      !SDK_ONLY_KEYS.has(k),
  )
  if (unknown.length) {
    throw new UsageError(`${file} has unknown keys: ${unknown.join(', ')}`)
  }
  const out: Partial<Config> = {}
  for (const key of SHARED_KEYS) {
    const value = object[key]
    if (value === undefined) continue
    if (typeof value !== 'string') throw new UsageError(`${key} in ${file} must be a string`)
    out[key] = value
  }
  if (object.sync !== undefined) out.sync = readSync(object.sync, file)
  return out
}

/** The documented environment variables, and nothing else. */
function fromEnv(env: NodeJS.ProcessEnv): Partial<Config> {
  const out: Partial<Config> = {}
  if (env.QUILLET_API_URL) out.apiUrl = env.QUILLET_API_URL
  if (env.QUILLET_PROJECT) out.project = env.QUILLET_PROJECT
  if (env.QUILLET_ENV) out.env = env.QUILLET_ENV
  if (env.QUILLET_LOCALE) out.locale = env.QUILLET_LOCALE
  return out
}

/**
 * Flags over environment over file (spec §3). Nothing here is required: a command
 * that needs a project or an environment asks for it through `require*`, so
 * `quillet login` and `quillet init` run in a directory that has no config at all.
 */
export function loadConfig(flags: ConfigFlags, io: Pick<Io, 'cwd' | 'env'>): Config {
  const file = findConfigFile(io.cwd, io.env)
  const fromFile = file ? readConfigFile(file, io.env) : {}
  const merged: Config = { ...fromFile, ...fromEnv(io.env), file }
  for (const [key, value] of Object.entries(flags) as [keyof ConfigFlags, string | undefined][]) {
    if (value !== undefined) merged[key] = value
  }

  if (merged.apiUrl !== undefined) {
    const apiUrl = merged.apiUrl.replace(/\/+$/, '')
    // The value itself is never printed: a mistyped `${…}` could have made it a secret.
    if (!/^https?:\/\/[^/?#]+$/.test(apiUrl)) {
      throw new UsageError(
        `The API URL must be an origin like https://cms.example.com — check --api-url, QUILLET_API_URL${file ? ` or ${file}` : ''}`,
      )
    }
    merged.apiUrl = apiUrl
  }
  if (merged.project !== undefined && !SLUG.test(merged.project)) {
    throw new UsageError(
      `project must be a slug of lowercase letters, digits and dashes, got "${merged.project}"`,
    )
  }
  if (merged.env !== undefined && !SLUG.test(merged.env)) {
    throw new UsageError(
      `env must be a slug of lowercase letters, digits and dashes, got "${merged.env}"`,
    )
  }
  return merged
}

export function requireApiUrl(c: Config): string {
  if (!c.apiUrl) {
    throw new UsageError(
      'No API URL. Pass --api-url, set QUILLET_API_URL, or put "apiUrl" in .quilletrc.',
    )
  }
  return c.apiUrl
}

export function requireProject(c: Config): string {
  if (!c.project) {
    throw new UsageError(
      'No project. Pass --project, set QUILLET_PROJECT, or put "project" in .quilletrc.',
    )
  }
  return c.project
}

export function requireEnv(c: Config): string {
  if (!c.env) {
    throw new UsageError('No environment. Pass --env, set QUILLET_ENV, or put "env" in .quilletrc.')
  }
  return c.env
}

export function requireSync(c: Config): SyncConfig {
  if (!c.sync) {
    throw new UsageError('This directory is not set up for sync. Run quillet init first.')
  }
  return c.sync
}

/** Read-modify-write of a JSON `.quilletrc`, so `init` keeps whatever else is in it. */
export function writeConfigFile(path: string, patch: Partial<Config>): void {
  const file = resolve(path)
  if (!basename(file).startsWith('.quilletrc')) {
    throw new UsageError(`quillet init needs a JSON .quilletrc; ${file} is a module`)
  }
  let current: Record<string, unknown> = {}
  if (existsSync(file)) {
    try {
      current = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    } catch (cause) {
      throw new UsageError(`${file} is not valid JSON: ${(cause as Error).message}`)
    }
  }
  const values = { ...patch }
  // `file` says where a config came from; it is never one of its keys.
  delete values.file
  writeFileSync(file, JSON.stringify({ ...current, ...values }, null, 2) + '\n')
}
