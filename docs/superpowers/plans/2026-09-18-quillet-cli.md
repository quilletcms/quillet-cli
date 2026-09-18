# `@quillet/cli` Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build `@quillet/cli`, the `quillet` command line over the Quillet management API: credentials, every content, publishing, asset, folder, key and member command, the sync workflow, and backup with a lossy restore.

**Architecture:** One ESM package. `run(argv, io)` builds a `commander` program from command groups and returns an exit code; every side effect goes through an injected `Io` so tests drive the real parser with a fake API and fake stdio. A typed `openapi-fetch` client over the CMS's `openapi.json` with retry and one error tree; `config.ts` (the shared `.quilletrc` plus a `sync` section), `credentials.ts` (`~/.quillet/credentials` or `QUILLET_MANAGEMENT_KEY`), `output.ts` (human or `--json`). Two real subsystems: `sync/` (layout, lock, three-way diff, push, pull) and `backup/` (archive format, export walk, lossy restore).

**Tech Stack:** TypeScript 6 (strict, NodeNext), Node 26 (`engines >=22.12`), ESM, `tsc`, Vitest 5, ESLint 10 + typescript-eslint 8 + Prettier 3 (CMS rules), `commander` 15, `openapi-fetch` 0.17, `openapi-typescript` 7, `tar` 7, `@inquirer/prompts` 8, `picocolors` 1.

**Spec:** `docs/superpowers/specs/2026-09-18-quillet-cli-design.md` (this repository). Read it first; each task cites its sections. Where the plan and the spec disagree, the spec wins.

## Global Constraints

- Node `>=22.12` in `engines`; `.nvmrc` = `26`. ESM only, `"type": "module"`, built by `tsc` alone into `dist/`.
- The secret (a key's, a token's) never appears in stdout, stderr, a log line, an error message or a URL. `api/errors.ts` redacts it from every envelope. `keys create` prints the minted secret once, on stdout, and nothing else on stdout.
- Credentials come only from `--key`, `QUILLET_MANAGEMENT_KEY` or the store (spec §4). Never from `.quilletrc`; a `key` in the file is refused, as the SDK refuses it.
- `--json` output is nothing but one JSON document on stdout; progress and warnings go to stderr.
- Exit codes exactly as spec §5.3: 0 done, 1 API or other failure, 2 usage, 3 decision needed, 4 credential.
- Destructive commands confirm on a TTY and refuse without `--yes` off a TTY (spec §5.4).
- Prettier `semi: false, singleQuote: true, printWidth: 100, trailingComma: 'all'`. Tests under `test/` mirroring `src/`, `*.test.ts`; unit and command tests never hit the network (`io.fetch` is injected); the integration suite is gated by `QUILLET_SMOKE_*`.
- Commit messages: `type(scope): sentence`, lower case, no period, Co-Authored-By trailer after a blank line.
- Branches: `feat/cli` is the base. Lanes `feat/cli-verbs-a`, `feat/cli-verbs-b`, `feat/cli-sync`, `feat/cli-backup` branch from `feat/cli` after Task 2 is merged, each in its own worktree. Lanes never edit `src/main.ts`, `src/commands/index.ts`, `package.json` or `README.md`; Task 7 owns those. A lane's tests pass its own groups to `run(argv, io, groups)`.

## Execution shape

```
Task 1 (base)  scaffold, wire types, io, errors, client, test helpers
Task 2 (base)  config, credentials, output, main.ts with run(argv, io, groups)
   ├─ Task 3  lane verbs-a   auth, projects, envs, keys, members, folders
   ├─ Task 4  lane verbs-b   content, publish, schemas, types, assets
   ├─ Task 5  lane sync      sync/* and the init/pull/push/diff/status commands
   └─ Task 6  lane backup    backup/* and the backup/restore commands
Task 7 (integration)  commands/index.ts, cli.ts bin, README, CI, integration suite
```

## File structure

| File | Task | Responsibility |
|---|---|---|
| tooling files, `openapi.json`, `scripts/api-sync.mjs`, `src/api/schema.ts` | 1 | as the SDK's Task 1, adapted |
| `src/io.ts` | 1 | `Io` interface and `realIo()` |
| `src/api/errors.ts` | 1 | `CliError` tree, `errorFromResponse`, `redact` |
| `src/api/client.ts` | 1 | `createApi`, `must`, retry |
| `test/helpers/fake-io.ts`, `test/helpers/fake-api.ts` | 1 | fake stdio/home/env; a route table answering `fetch` |
| `src/config.ts` | 2 | `loadConfig`, `requireProject`, `requireEnv`, the `sync` section |
| `src/credentials.ts` | 2 | store read/write, `resolveCredential` |
| `src/output.ts` | 2 | `Printer`: `list`, `show`, `done`, `json`, `warn`, `progress` |
| `src/main.ts` | 2 | `run(argv, io, groups?)`, global flags, `Context`, error → exit code |
| `src/commands/auth.ts`, `projects.ts`, `envs.ts`, `keys.ts`, `members.ts`, `folders.ts` | 3 | thin verbs |
| `src/commands/content.ts`, `publish.ts`, `schemas.ts`, `types.ts`, `assets.ts` | 4 | thin verbs, multipart, streams |
| `src/sync/layout.ts`, `lock.ts`, `diff.ts`, `push.ts`, `pull.ts`, `src/commands/sync.ts` | 5 | the sync workflow |
| `src/backup/archive.ts`, `export.ts`, `restore.ts`, `src/commands/backup.ts` | 6 | backup and restore |
| `src/commands/index.ts`, `src/cli.ts`, `README.md`, `.github/workflows/*`, `test/integration/*` | 7 | wiring, docs, CI, integration |

---

### Task 1: Scaffold, wire types, `Io`, errors, client, test helpers

Sequential, on `feat/cli`.

**Files:**
- Create: `package.json`, `tsconfig.json`, `tsconfig.build.json`, `eslint.config.js`, `.prettierrc`, `.prettierignore`, `.gitignore`, `.nvmrc`, `vitest.config.ts`, `scripts/api-sync.mjs`, `openapi.json` (copied), `src/api/schema.ts` (generated)
- Create: `src/io.ts`, `src/api/errors.ts`, `src/api/client.ts`, `test/helpers/fake-io.ts`, `test/helpers/fake-api.ts`
- Test: `test/api/errors.test.ts`, `test/api/client.test.ts`

**Interfaces (produces):**
```ts
// io.ts
export interface Io {
  stdout(text: string): void            // text is written as-is; callers add '\n'
  stderr(text: string): void
  readStdin(): Promise<string>
  prompt(q: { message: string; secret?: boolean }): Promise<string>
  confirm(message: string): Promise<boolean>
  isTTY: boolean
  env: NodeJS.ProcessEnv
  cwd: string
  home: string
  fetch: typeof fetch
  now(): Date
  version: string                       // the package version, for User-Agent and manifests
}
export function realIo(version: string): Io
// api/errors.ts
export class CliError extends Error { readonly exitCode: number; constructor(message: string, exitCode?: number /* 1 */) }
export class UsageError extends CliError      // exit 2
export class AuthError extends CliError       // exit 4
export class DecisionError extends CliError   // exit 3
export class ApiError extends CliError { readonly status: number; readonly code: string; readonly fields: Record<string, string>; readonly details: Record<string, unknown> }
export class NetworkError extends CliError
export function redact(text: string, secret: string | undefined): string
export function errorFromEnvelope(status: number, body: unknown, secret?: string): ApiError | AuthError
export async function errorFromResponse(res: Response, secret?: string): Promise<ApiError | AuthError>
// api/client.ts
export type Api = ReturnType<typeof createClient<paths>>        // openapi-fetch client
export interface ApiOptions { apiUrl: string; credential?: { keyId: string; secret: string }; fetch: typeof fetch; version: string; sleep?: (ms: number) => Promise<void> }
export function createApi(options: ApiOptions): Api
export function must<T>(result: { data?: T; error?: unknown; response: Response }): T   // throws the mapped error
export const withRetry: (fetchImpl: typeof fetch, attempts: number, sleep?: (ms: number) => Promise<void>) => typeof fetch
// test/helpers/fake-api.ts
export type Route = (req: { method: string; path: string; url: URL; headers: Headers; body: unknown; raw: Request }) => [number, unknown?, Record<string, string>?] | Promise<[number, unknown?, Record<string, string>?]>
export function fakeApi(routes: Record<string, Route>): { fetch: typeof fetch; calls: Array<{ method: string; path: string; body: unknown; headers: Headers }> }
// keys are 'GET /api/v1/projects' or 'PUT /api/v1/projects/acme/envs/main/documents/*' (a trailing * matches the rest); an unmatched call answers 404 { error: 'not_found', message: 'No route in the fake for …' }
// test/helpers/fake-io.ts
export function fakeIo(over?: Partial<{ env: NodeJS.ProcessEnv; cwd: string; home: string; isTTY: boolean; stdin: string; answers: string[]; confirms: boolean[]; fetch: typeof fetch; now: Date }>): Io & { out: string[]; err: string[]; prompts: string[] }
// out/err collect every write; prompts records the messages asked; answers/confirms are consumed in order and throw when exhausted; home defaults to a fresh temp dir
```

- [ ] **Step 1: Tooling.** Copy the SDK's `.nvmrc`, `.gitignore`, `.prettierrc`, `.prettierignore` (with `src/api/schema.ts` and `docs` listed), `eslint.config.js`, `vitest.config.ts`, `tsconfig.json` (add `"resolveJsonModule": true`), `tsconfig.build.json` (`sourceMap: false`) from `/Users/iegorkozakov/projects/Quillet/quillet-js` verbatim, then `package.json`:

```json
{
  "name": "@quillet/cli",
  "version": "0.1.0",
  "description": "The Quillet CMS command line",
  "license": "MIT",
  "type": "module",
  "engines": { "node": ">=22.12" },
  "repository": { "type": "git", "url": "git+https://github.com/quilletcms/quillet-cli.git" },
  "bin": { "quillet": "./dist/cli.js" },
  "files": ["dist", "README.md", "LICENSE"],
  "publishConfig": { "access": "public" },
  "scripts": {
    "build": "tsc -p tsconfig.build.json",
    "typecheck": "tsc -p tsconfig.json --noEmit",
    "test": "vitest run",
    "lint": "eslint . && prettier --check .",
    "format": "prettier --write .",
    "api:sync": "node scripts/api-sync.mjs",
    "api:types": "openapi-typescript openapi.json -o src/api/schema.ts"
  },
  "dependencies": {
    "@inquirer/prompts": "^8.7.2",
    "commander": "^15.0.0",
    "openapi-fetch": "^0.17.0",
    "picocolors": "^1.1.1",
    "tar": "^7.5.22"
  },
  "devDependencies": {
    "@eslint/js": "^10.0.1",
    "@types/node": "^26.6.1",
    "eslint": "^10.10.0",
    "eslint-config-prettier": "^10.1.8",
    "globals": "^17.12.0",
    "openapi-typescript": "^7.13.0",
    "prettier": "^3.9.8",
    "typescript": "^6.0.3",
    "typescript-eslint": "^8.70.0",
    "vitest": "^5.0.1"
  },
  "overrides": { "openapi-typescript": { "typescript": "$typescript" } }
}
```

Add a `LICENSE` (MIT, "Copyright (c) 2026 Quillet contributors"). `scripts/api-sync.mjs` as the SDK's. Then `npm install && npm run api:sync -- /Users/iegorkozakov/projects/Quillet/quillet-cms/openapi.json` and confirm `src/api/schema.ts` exports `paths`.

- [ ] **Step 2: `src/io.ts`**

```ts
import { input, password, confirm as ask } from '@inquirer/prompts'
import { homedir } from 'node:os'

export interface Io {
  stdout(text: string): void
  stderr(text: string): void
  readStdin(): Promise<string>
  prompt(q: { message: string; secret?: boolean }): Promise<string>
  confirm(message: string): Promise<boolean>
  isTTY: boolean
  env: NodeJS.ProcessEnv
  cwd: string
  home: string
  fetch: typeof fetch
  now(): Date
  version: string
}

/** The process, as the one object every command touches the world through. */
export function realIo(version: string): Io {
  return {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
    readStdin: async () => {
      const chunks: Buffer[] = []
      for await (const chunk of process.stdin) chunks.push(chunk as Buffer)
      return Buffer.concat(chunks).toString('utf8')
    },
    prompt: (q) => (q.secret ? password({ message: q.message, mask: '*' }) : input({ message: q.message })),
    confirm: (message) => ask({ message, default: false }),
    isTTY: Boolean(process.stdout.isTTY && process.stdin.isTTY),
    env: process.env,
    cwd: process.cwd(),
    home: process.env.QUILLET_HOME ?? homedir(),
    fetch: globalThis.fetch,
    now: () => new Date(),
    version,
  }
}
```

- [ ] **Step 3: errors — failing test** (`test/api/errors.test.ts`)

```ts
import { describe, expect, it } from 'vitest'
import { ApiError, AuthError, CliError, DecisionError, UsageError, errorFromResponse, redact } from '../../src/api/errors.js'

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })

describe('errorFromResponse', () => {
  it('maps the envelope, keeps 422 fields, and picks the exit code by status', async () => {
    const e = await errorFromResponse(json(422, { error: 'validation_failed', message: 'Bad.', fields: { locale: 'Unknown locale.' } }))
    expect(e).toBeInstanceOf(ApiError)
    expect(e).toMatchObject({ status: 422, code: 'validation_failed', exitCode: 1, fields: { locale: 'Unknown locale.' } })
    expect((await errorFromResponse(json(409, { error: 'in_use', message: 'Used.', usedBy: [] }))).exitCode).toBe(3)
    expect(await errorFromResponse(json(401, { error: 'unauthorized', message: 'Invalid API key.' }))).toBeInstanceOf(AuthError)
    expect((await errorFromResponse(json(403, { error: 'forbidden', message: 'This needs the owner role, which an API key never has.' }))).exitCode).toBe(4)
    expect((await errorFromResponse(json(403, { error: 'forbidden', message: 'This needs the content:write scope.' }))).exitCode).toBe(4)
    expect((await errorFromResponse(json(404, { error: 'not_found', message: 'No.' }))).exitCode).toBe(1)
    expect((await errorFromResponse(new Response('<html>', { status: 502 }))).code).toBe('http_502')
  })
  it('redacts the secret from message and details', async () => {
    const e = await errorFromResponse(json(401, { error: 'unauthorized', message: 'Key qs_abc is wrong', echo: 'qs_abc' }), 'qs_abc')
    expect(e.message).toBe('Key [redacted] is wrong')
    expect(JSON.stringify((e as ApiError).details)).not.toContain('qs_abc')
  })
})

describe('classes', () => {
  it('carry exit codes', () => {
    expect(new CliError('x').exitCode).toBe(1)
    expect(new UsageError('x').exitCode).toBe(2)
    expect(new DecisionError('x').exitCode).toBe(3)
    expect(new AuthError('x').exitCode).toBe(4)
    expect(redact('a s b', 's')).toBe('a [redacted] b')
  })
})
```

- [ ] **Step 4: `src/api/errors.ts`**

```ts
export class CliError extends Error {
  readonly exitCode: number
  constructor(message: string, exitCode = 1, options?: { cause?: unknown }) {
    super(message, options)
    this.name = new.target.name
    this.exitCode = exitCode
  }
}
export class UsageError extends CliError { constructor(message: string) { super(message, 2) } }
export class DecisionError extends CliError { constructor(message: string) { super(message, 3) } }
export class AuthError extends CliError { constructor(message: string) { super(message, 4) } }
export class NetworkError extends CliError { constructor(message: string, cause?: unknown) { super(message, 1, { cause }) } }

export class ApiError extends CliError {
  readonly status: number
  readonly code: string
  readonly fields: Record<string, string>
  readonly details: Record<string, unknown>
  constructor(message: string, init: { status: number; code: string; fields?: Record<string, string>; details?: Record<string, unknown>; exitCode?: number }) {
    super(message, init.exitCode ?? (init.status === 409 ? 3 : 1))
    this.status = init.status
    this.code = init.code
    this.fields = init.fields ?? {}
    this.details = init.details ?? {}
  }
}

export function redact(text: string, secret: string | undefined): string {
  return secret ? text.split(secret).join('[redacted]') : text
}
function redactDeep(value: unknown, secret: string | undefined): unknown {
  if (typeof value === 'string') return redact(value, secret)
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, secret))
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactDeep(v, secret)]))
  return value
}

/** 401 and every 403 are credential problems (exit 4); 409 is a decision (exit 3); the rest exit 1. */
export async function errorFromResponse(res: Response, secret?: string): Promise<ApiError | AuthError> {
  let code = `http_${res.status}`
  let message = `Quillet answered ${res.status}`
  let fields: Record<string, string> = {}
  let details: Record<string, unknown> = {}
  const text = await res.text().catch(() => '')
  try {
    const body = JSON.parse(text) as Record<string, unknown>
    if (body && typeof body.error === 'string') {
      const { error, message: sentence, fields: f, ...rest } = body
      code = error
      if (typeof sentence === 'string') message = sentence
      if (f && typeof f === 'object') fields = redactDeep(f, secret) as Record<string, string>
      details = redactDeep(rest, secret) as Record<string, unknown>
    }
  } catch { /* not JSON */ }
  message = redact(message, secret)
  if (res.status === 401 || res.status === 403) return new AuthError(message)
  return new ApiError(message, { status: res.status, code, fields, details })
}
```

`AuthError` from a 403 loses the code and fields; that is intended — the message is the whole story for a credential problem.

- [ ] **Step 5: client — failing test** (`test/api/client.test.ts`)

```ts
import { describe, expect, it } from 'vitest'
import { createApi, must, withRetry } from '../../src/api/client.js'
import { ApiError, NetworkError } from '../../src/api/errors.js'
import { fakeApi } from '../helpers/fake-api.js'

const opts = (fetch: typeof fetch) => ({ apiUrl: 'https://cms.test', credential: { keyId: 'qk_1', secret: 'qs_1' }, fetch, version: '0.1.0', sleep: async () => {} })

describe('createApi', () => {
  it('sends basic auth and a user agent, and must() unwraps data', async () => {
    const { fetch, calls } = fakeApi({ 'GET /api/v1/auth/me': () => [200, { id: 'u1', email: 'a@b.c', name: 'A' }] })
    const api = createApi(opts(fetch))
    const me = must(await api.GET('/api/v1/auth/me'))
    expect(me.email).toBe('a@b.c')
    expect(calls[0].headers.get('authorization')).toBe(`Basic ${Buffer.from('qk_1:qs_1').toString('base64')}`)
    expect(calls[0].headers.get('user-agent')).toBe('quillet-cli/0.1.0')
  })
  it('must() throws the mapped error with the secret redacted', async () => {
    const { fetch } = fakeApi({ 'GET /api/v1/auth/me': () => [422, { error: 'validation_failed', message: 'qs_1 bad', fields: { x: 'y' } }] })
    const r = await createApi(opts(fetch)).GET('/api/v1/auth/me')
    let thrown: unknown
    try { must(r) } catch (e) { thrown = e }
    expect(thrown).toBeInstanceOf(ApiError)
    expect((thrown as ApiError).message).toBe('[redacted] bad')
    expect((thrown as ApiError).fields).toEqual({ x: 'y' })
  })
  it('retries 429 and 503 on GET only, and wraps a thrown fetch', async () => {
    let n = 0
    const { fetch, calls } = fakeApi({ 'GET /api/v1/projects': () => (n++ < 2 ? [503, {}] : [200, []]) })
    must(await createApi(opts(fetch)).GET('/api/v1/projects'))
    expect(calls).toHaveLength(3)
    const boom = withRetry(() => { throw new TypeError('fetch failed') }, 0)
    await expect(boom('https://cms.test/x?secret=1')).rejects.toBeInstanceOf(NetworkError)
  })
})
```

`must()` is synchronous and takes the awaited result object: `must(await api.GET(...))` is the only correct call shape.

- [ ] **Step 6: `src/api/client.ts`**

```ts
import createClient from 'openapi-fetch'
import type { paths } from './schema.js'
import { NetworkError, errorFromResponse } from './errors.js'

export type Api = ReturnType<typeof createClient<paths>>

export interface ApiOptions {
  apiUrl: string
  credential?: { keyId: string; secret: string }
  fetch: typeof fetch
  version: string
  sleep?: (ms: number) => Promise<void>
}

const MAX_DELAY = 5000
const delay = (res: Response, attempt: number) => {
  const h = Number(res.headers.get('retry-after'))
  return Number.isFinite(h) && h > 0 ? Math.min(h * 1000, MAX_DELAY) : Math.min(250 * 2 ** attempt, MAX_DELAY)
}

/** 429 and 503 retried for GET and HEAD; a thrown fetch becomes NetworkError naming the origin only. */
export function withRetry(fetchImpl: typeof fetch, attempts: number, sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))): typeof fetch {
  return (async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
    for (let attempt = 0; ; attempt++) {
      let res: Response
      try { res = await fetchImpl(input, init) } catch (cause) { throw new NetworkError(`Could not reach ${new URL(url).origin}`, cause) }
      const retryable = (method === 'GET' || method === 'HEAD') && (res.status === 429 || res.status === 503)
      if (!retryable || attempt >= attempts) return res
      await res.body?.cancel().catch(() => {})
      await sleep(delay(res, attempt))
    }
  }) as typeof fetch
}

let currentSecret: string | undefined

export function createApi(options: ApiOptions): Api {
  currentSecret = options.credential?.secret
  const api = createClient<paths>({ baseUrl: options.apiUrl.replace(/\/+$/, ''), fetch: withRetry(options.fetch, 2, options.sleep) })
  api.use({
    onRequest({ request }) {
      if (options.credential) request.headers.set('authorization', `Basic ${btoa(`${options.credential.keyId}:${options.credential.secret}`)}`)
      request.headers.set('user-agent', `quillet-cli/${options.version}`)
      return request
    },
  })
  return api
}

/**
 * Unwraps an openapi-fetch result or throws the mapped error. Call as
 * `must(await api.GET(...))`. openapi-fetch has already parsed a JSON error
 * body into `result.error`, so the mapping is synchronous.
 */
export function must<T>(result: { data?: T; error?: unknown; response: Response }): T {
  if (result.response.ok) return result.data as T
  throw errorFromEnvelope(result.response.status, result.error, currentSecret)
}
```

`errors.ts` therefore exposes the body-parsing half on its own; `errorFromResponse` becomes a thin wrapper over it. Add to `errors.ts` (and to the Interfaces block):

```ts
/** The mapping over an already-parsed envelope (or any non-envelope body). */
export function errorFromEnvelope(status: number, body: unknown, secret?: string): ApiError | AuthError {
  let code = `http_${status}`
  let message = `Quillet answered ${status}`
  let fields: Record<string, string> = {}
  let details: Record<string, unknown> = {}
  if (body && typeof body === 'object' && typeof (body as { error?: unknown }).error === 'string') {
    const { error, message: sentence, fields: f, ...rest } = body as Record<string, unknown>
    code = error as string
    if (typeof sentence === 'string') message = sentence
    if (f && typeof f === 'object') fields = redactDeep(f, secret) as Record<string, string>
    details = redactDeep(rest, secret) as Record<string, unknown>
  }
  message = redact(message, secret)
  if (status === 401 || status === 403) return new AuthError(message)
  return new ApiError(message, { status, code, fields, details })
}

export async function errorFromResponse(res: Response, secret?: string): Promise<ApiError | AuthError> {
  const text = await res.text().catch(() => '')
  let body: unknown = null
  try { body = JSON.parse(text) } catch { /* not JSON */ }
  return errorFromEnvelope(res.status, body, secret)
}
```

Replace the `errorFromResponse` written in Step 4 with these two functions. The module-level `currentSecret` in `client.ts` is set by the last `createApi`; the CLI creates one client per run, so that is sound, and the redaction test proves it.

- [ ] **Step 7: test helpers**

`test/helpers/fake-api.ts`:
```ts
export type Answer = [number, unknown?, Record<string, string>?]
export type Route = (req: { method: string; path: string; url: URL; headers: Headers; body: unknown; raw: Request }) => Answer | Promise<Answer>

export function fakeApi(routes: Record<string, Route>) {
  const calls: Array<{ method: string; path: string; body: unknown; headers: Headers }> = []
  const table = Object.entries(routes).map(([k, fn]) => {
    const [method, pattern] = k.split(' ')
    const prefix = pattern.endsWith('*') ? pattern.slice(0, -1) : null
    return { method, pattern, prefix, fn }
  })
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = input instanceof Request ? input : new Request(input, init)
    const url = new URL(raw.url)
    const method = raw.method.toUpperCase()
    const type = raw.headers.get('content-type') ?? ''
    const body = raw.body === null ? undefined : type.includes('json') ? await raw.clone().json() : type.includes('multipart') ? await raw.clone().formData() : await raw.clone().text()
    calls.push({ method, path: url.pathname, body, headers: raw.headers })
    const hit = table.find((r) => r.method === method && (r.prefix !== null ? url.pathname.startsWith(r.prefix) : url.pathname === r.pattern))
    if (!hit) return json(404, { error: 'not_found', message: `No route in the fake for ${method} ${url.pathname}` })
    const [status, answer, headers] = await hit.fn({ method, path: url.pathname, url, headers: raw.headers, body, raw })
    if (answer instanceof Uint8Array || typeof answer === 'string') return new Response(answer, { status, headers })
    return json(status, answer ?? null, headers)
  }) as typeof fetch
  return { fetch: fetchImpl, calls }
}
const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })
```

`test/helpers/fake-io.ts`:
```ts
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Io } from '../../src/io.js'

export function fakeIo(over: Partial<{ env: NodeJS.ProcessEnv; cwd: string; home: string; isTTY: boolean; stdin: string; answers: string[]; confirms: boolean[]; fetch: typeof fetch; now: Date }> = {}) {
  const out: string[] = []
  const err: string[] = []
  const prompts: string[] = []
  const answers = [...(over.answers ?? [])]
  const confirms = [...(over.confirms ?? [])]
  const home = over.home ?? mkdtempSync(join(tmpdir(), 'quillet-cli-home-'))
  const io: Io & { out: string[]; err: string[]; prompts: string[] } = {
    out, err, prompts,
    stdout: (t) => { out.push(t) },
    stderr: (t) => { err.push(t) },
    readStdin: async () => over.stdin ?? '',
    prompt: async (q) => { prompts.push(q.message); if (!answers.length) throw new Error(`no answer for prompt: ${q.message}`); return answers.shift()! },
    confirm: async (m) => { prompts.push(m); if (!confirms.length) throw new Error(`no answer for confirm: ${m}`); return confirms.shift()! },
    isTTY: over.isTTY ?? false,
    env: over.env ?? {},
    cwd: over.cwd ?? mkdtempSync(join(tmpdir(), 'quillet-cli-cwd-')),
    home,
    fetch: over.fetch ?? (async () => new Response(null, { status: 599 })),
    now: () => over.now ?? new Date('2026-09-18T12:00:00Z'),
    version: '0.1.0',
  }
  return io
}
export const stdoutOf = (io: { out: string[] }) => io.out.join('')
export const stderrOf = (io: { err: string[] }) => io.err.join('')
```

- [ ] **Step 8: run everything, commit** — `npx vitest run && npm run lint && npm run typecheck && npm run build`, then `chore: scaffold the cli with wire types, io, errors and the api client`.

---

### Task 2: Config, credentials, output, `run(argv, io, groups)`

Sequential, on `feat/cli`, after Task 1. Implements spec §3, §4, §5.2–5.4 and the entry every lane registers into.

**Files:**
- Create: `src/config.ts`, `src/credentials.ts`, `src/output.ts`, `src/main.ts`
- Test: `test/config.test.ts`, `test/credentials.test.ts`, `test/output.test.ts`, `test/main.test.ts`

**Interfaces (produces):**
```ts
// config.ts
export interface SyncScope { prefix: string; locales?: string[] }
export interface SyncConfig { contentDir: string; scope: SyncScope[] }
export interface Config { apiUrl?: string; project?: string; env?: string; locale?: string; sync?: SyncConfig; file: string | null }
export interface ConfigFlags { apiUrl?: string; project?: string; env?: string; locale?: string }
export const CONFIG_FILES: readonly string[]                      // as the SDK's
export function findConfigFile(cwd: string, env: NodeJS.ProcessEnv): string | null   // QUILLET_CONFIG must exist
export function readConfigFile(path: string, env: NodeJS.ProcessEnv): Partial<Config> // ${VAR}; refuses key, unknown keys; ignores the SDK's assets/cache/refs/retry
export function loadConfig(flags: ConfigFlags, io: Pick<Io, 'cwd' | 'env'>): Config   // flags > env > file; validates slugs; never throws for a missing project/env
export function requireApiUrl(c: Config): string    // UsageError naming --api-url / QUILLET_API_URL / apiUrl
export function requireProject(c: Config): string   // UsageError naming --project / QUILLET_PROJECT / project
export function requireEnv(c: Config): string       // UsageError naming --env / QUILLET_ENV / env
export function requireSync(c: Config): SyncConfig  // UsageError: "Run quillet init first"
export function writeConfigFile(path: string, patch: Partial<Config>): void   // read-modify-write of a JSON .quilletrc (init uses it)
// credentials.ts
export interface Credential { keyId: string; secret: string }
export function storePath(io: Pick<Io, 'home'>): string          // <home>/.quillet/credentials
export function readStore(io: Pick<Io, 'home'>): Record<string, Credential & { savedAt: string }>   // {} when absent; CliError when group/world readable on POSIX
export function writeStore(io: Pick<Io, 'home' | 'now'>, store: Record<string, Credential & { savedAt: string }>): void   // mkdir -p 0700, write 0600
export function resolveCredential(io: Pick<Io, 'home' | 'env'>, apiUrl: string, flagKey?: string): Credential | null   // --key > QUILLET_MANAGEMENT_KEY > store[apiUrl]
export function parseKey(text: string): Credential   // 'id:secret'; UsageError otherwise
// output.ts
export interface Column<T> { header: string; value: (row: T) => string | number | null | undefined; align?: 'left' | 'right' }
export class Printer {
  constructor(io: Io, flags: { json: boolean; quiet: boolean; color: boolean })
  list<T>(rows: T[], columns: Column<T>[], jsonValue?: unknown): void   // human: aligned columns with headers, or "(none)"; json: jsonValue ?? rows
  show(record: Record<string, unknown>, jsonValue?: unknown): void     // human: key: value lines, nested objects as JSON on one line
  done(summary: string, jsonValue?: unknown): void                     // human: summary + '\n' unless quiet; json: jsonValue ?? { ok: true, summary }
  raw(text: string): void                                              // stdout as-is (content get, keys create)
  warn(text: string): void                                             // stderr, yellow on a TTY
  progress(text: string): void                                         // stderr, only when !json && !quiet; overwrites a line on a TTY, appends otherwise
  json(value: unknown): void                                           // stdout, JSON.stringify(value, null, 2) + '\n'
  error(err: CliError): void                                           // human: red message + fields one per line; json: { error, message, fields }
}
// main.ts
export interface GlobalFlags { apiUrl?: string; project?: string; env?: string; locale?: string; key?: string; json: boolean; yes: boolean; quiet: boolean; verbose: boolean }
export interface Context {
  io: Io
  flags: GlobalFlags
  config(): Config                                    // memoised loadConfig
  api(): Api                                          // memoised createApi with the resolved credential; AuthError(4) "Run quillet login for <url>" when none
  apiUrl(): string; project(): string; env(): string; locale(): string | undefined
  out: Printer
  confirm(question: string): Promise<void>            // spec §5.4: --yes → ok; TTY → ask, refuse on no (DecisionError? no: exit 1 "Cancelled."); no TTY without --yes → UsageError
}
export interface CommandGroup { register(program: Command, ctx: Context): void }
export async function run(argv: string[], io: Io, groups?: CommandGroup[]): Promise<number>   // default groups come from ./commands/index.js (Task 7); until then, [] 
```

- [ ] **Step 1: config — failing test** (`test/config.test.ts`)

```ts
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { UsageError } from '../src/api/errors.js'
import { findConfigFile, loadConfig, readConfigFile, requireEnv, requireProject, requireSync, writeConfigFile } from '../src/config.js'

const dir = (files: Record<string, string> = {}) => {
  const root = mkdtempSync(join(tmpdir(), 'quillet-cli-cfg-'))
  for (const [n, c] of Object.entries(files)) { mkdirSync(join(root, n, '..'), { recursive: true }); writeFileSync(join(root, n), c) }
  return root
}

describe('readConfigFile', () => {
  it('reads the shared keys and the sync section, ignores the SDK keys, refuses key and unknowns', () => {
    const root = dir({ '.quilletrc': '{ "apiUrl": "${CMS}", "project": "acme", "env": "main", "assets": { "mode": "proxy" }, "cache": { "ttl": 5 }, "sync": { "contentDir": "content", "scope": [{ "prefix": "docs/" }] } }' })
    expect(readConfigFile(join(root, '.quilletrc'), { CMS: 'https://cms.test' })).toEqual({ apiUrl: 'https://cms.test', project: 'acme', env: 'main', sync: { contentDir: 'content', scope: [{ prefix: 'docs/' }] } })
    expect(() => readConfigFile(join(dir({ '.quilletrc': '{ "key": { "id": "x" } }' }), '.quilletrc'), {})).toThrow(/QUILLET_MANAGEMENT_KEY/)
    expect(() => readConfigFile(join(dir({ '.quilletrc': '{ "sinc": {} }' }), '.quilletrc'), {})).toThrow(/sinc/)
    expect(() => readConfigFile(join(dir({ '.quilletrc': '{ "apiUrl": "${QUILLET_MANAGEMENT_KEY}" }' }), '.quilletrc'), { QUILLET_MANAGEMENT_KEY: 'a:b' })).toThrow(/QUILLET_MANAGEMENT_KEY/)
  })
  it('validates the sync section', () => {
    expect(() => readConfigFile(join(dir({ '.quilletrc': '{ "sync": { "scope": [{ "prefix": "docs" }] } }' }), '.quilletrc'), {})).toThrow(/prefix/)
    expect(() => readConfigFile(join(dir({ '.quilletrc': '{ "sync": { "scope": [] } }' }), '.quilletrc'), {})).toThrow(/scope/)
    expect(readConfigFile(join(dir({ '.quilletrc': '{ "sync": { "scope": [{ "prefix": "docs/", "locales": ["en-US"] }] } }' }), '.quilletrc'), {}).sync?.contentDir).toBe('content')
  })
})

describe('loadConfig', () => {
  it('layers flags over env over file, validates slugs, never requires project or env', () => {
    const root = dir({ '.quilletrc': '{ "apiUrl": "https://file.test", "project": "acme", "env": "dev" }' })
    const c = loadConfig({ env: 'main' }, { cwd: root, env: { QUILLET_API_URL: 'https://env.test' } })
    expect(c).toMatchObject({ apiUrl: 'https://env.test', project: 'acme', env: 'main', file: join(root, '.quilletrc') })
    expect(loadConfig({}, { cwd: dir(), env: {} })).toEqual({ file: null })
    expect(() => loadConfig({ project: 'Bad' }, { cwd: dir(), env: {} })).toThrow(/project/)
  })
  it('require* name every way to supply the value', () => {
    const c = loadConfig({}, { cwd: dir(), env: {} })
    expect(() => requireProject(c)).toThrow(UsageError)
    expect(() => requireProject(c)).toThrow(/--project.*QUILLET_PROJECT.*project/)
    expect(() => requireEnv(c)).toThrow(/--env.*QUILLET_ENV.*env/)
    expect(() => requireSync(c)).toThrow(/quillet init/)
  })
  it('QUILLET_CONFIG must exist', () => {
    expect(() => findConfigFile(dir(), { QUILLET_CONFIG: '/nope/.quilletrc' })).toThrow(/does not exist/)
  })
})

describe('writeConfigFile', () => {
  it('creates or patches a JSON rc, preserving other keys', () => {
    const root = dir({ '.quilletrc': '{ "apiUrl": "https://cms.test", "assets": { "mode": "signed" } }' })
    writeConfigFile(join(root, '.quilletrc'), { project: 'acme', sync: { contentDir: 'content', scope: [{ prefix: 'docs/' }] } })
    expect(JSON.parse(readFileSync(join(root, '.quilletrc'), 'utf8'))).toEqual({ apiUrl: 'https://cms.test', assets: { mode: 'signed' }, project: 'acme', sync: { contentDir: 'content', scope: [{ prefix: 'docs/' }] } })
    const fresh = join(dir(), '.quilletrc')
    writeConfigFile(fresh, { apiUrl: 'https://x.test' })
    expect(JSON.parse(readFileSync(fresh, 'utf8'))).toEqual({ apiUrl: 'https://x.test' })
  })
})
```

- [ ] **Step 2: `src/config.ts`** — port the SDK's `src/node/config.ts` (`findConfigFile`, `substitute` with the credential-variable refusal, `readConfigFile` through `createRequire` for modules) and change what differs:

```ts
const SHARED_KEYS = ['apiUrl', 'project', 'env', 'locale'] as const
const SDK_ONLY_KEYS = new Set(['assets', 'cache', 'refs', 'retry'])   // read by the SDK, ignored here
const SLUG = /^[a-z0-9][a-z0-9-]*$/
const PREFIX = /^([a-z0-9][a-z0-9_-]*\/)+$/

function readSync(raw: unknown, file: string): SyncConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new UsageError(`sync in ${file} must be an object`)
  const { contentDir = 'content', scope, ...rest } = raw as Record<string, unknown>
  const unknown = Object.keys(rest)
  if (unknown.length) throw new UsageError(`sync in ${file} has unknown keys: ${unknown.join(', ')}`)
  if (typeof contentDir !== 'string' || !contentDir) throw new UsageError(`sync.contentDir in ${file} must be a path`)
  if (!Array.isArray(scope) || scope.length === 0) throw new UsageError(`sync.scope in ${file} must list at least one { prefix } to manage`)
  const scopes = scope.map((entry, i) => {
    const e = entry as Record<string, unknown>
    if (!e || typeof e.prefix !== 'string' || !PREFIX.test(e.prefix)) throw new UsageError(`sync.scope[${i}].prefix in ${file} must be a folder path ending in /, like docs/`)
    if (e.locales !== undefined && (!Array.isArray(e.locales) || !e.locales.every((l) => typeof l === 'string'))) throw new UsageError(`sync.scope[${i}].locales in ${file} must be a list of locales`)
    return { prefix: e.prefix, ...(e.locales ? { locales: e.locales as string[] } : {}) }
  })
  return { contentDir, scope: scopes }
}
```

`readConfigFile` returns `{ apiUrl?, project?, env?, locale?, sync? }`; `loadConfig` merges flags > env (`QUILLET_API_URL`, `QUILLET_PROJECT`, `QUILLET_ENV`, `QUILLET_LOCALE`) > file, validates `project`/`env` against `SLUG` when present and `apiUrl` as an origin (stripping a trailing slash), and sets `file`. The `require*` messages, verbatim:

- `No project. Pass --project, set QUILLET_PROJECT, or put "project" in .quilletrc.`
- `No environment. Pass --env, set QUILLET_ENV, or put "env" in .quilletrc.`
- `No API URL. Pass --api-url, set QUILLET_API_URL, or put "apiUrl" in .quilletrc.`
- `This directory is not set up for sync. Run quillet init first.`

`writeConfigFile` reads the JSON if present (a module config is refused: `quillet init needs a JSON .quilletrc; <file> is a module`), shallow-merges the patch, writes with two-space indent and a trailing newline.

- [ ] **Step 3: credentials — failing test** (`test/credentials.test.ts`)

```ts
import { chmodSync, existsSync, readFileSync, statSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parseKey, readStore, resolveCredential, storePath, writeStore } from '../src/credentials.js'
import { fakeIo } from './helpers/fake-io.js'

describe('store', () => {
  it('writes 0600 under <home>/.quillet and reads it back', () => {
    const io = fakeIo()
    writeStore(io, { 'https://cms.test': { keyId: 'qk_1', secret: 'qs_1', savedAt: '2026-09-18T12:00:00.000Z' } })
    const p = storePath(io)
    expect(existsSync(p)).toBe(true)
    if (process.platform !== 'win32') expect(statSync(p).mode & 0o777).toBe(0o600)
    expect(readStore(io)['https://cms.test'].keyId).toBe('qk_1')
    expect(readFileSync(p, 'utf8')).toContain('"savedAt"')
  })
  it('refuses a readable store on posix and answers {} when absent', () => {
    const io = fakeIo()
    expect(readStore(io)).toEqual({})
    writeStore(io, {})
    if (process.platform !== 'win32') {
      chmodSync(storePath(io), 0o644)
      expect(() => readStore(io)).toThrow(/readable by others/)
    }
  })
})

describe('resolveCredential', () => {
  it('prefers --key, then QUILLET_MANAGEMENT_KEY, then the store entry for the url', () => {
    const io = fakeIo({ env: { QUILLET_MANAGEMENT_KEY: 'qk_env:qs_env' } })
    writeStore(io, { 'https://cms.test': { keyId: 'qk_s', secret: 'qs_s', savedAt: 'x' } })
    expect(resolveCredential(io, 'https://cms.test', 'qk_f:qs_f')).toEqual({ keyId: 'qk_f', secret: 'qs_f' })
    expect(resolveCredential(io, 'https://cms.test')).toEqual({ keyId: 'qk_env', secret: 'qs_env' })
    expect(resolveCredential({ ...io, env: {} }, 'https://cms.test')).toEqual({ keyId: 'qk_s', secret: 'qs_s' })
    expect(resolveCredential({ ...io, env: {} }, 'https://other.test')).toBeNull()
  })
  it('parseKey wants id:secret', () => {
    expect(parseKey('a:b:c')).toEqual({ keyId: 'a', secret: 'b:c' })
    expect(() => parseKey('nocolon')).toThrow(/keyId:secret/)
  })
})
```

- [ ] **Step 4: `src/credentials.ts`**

```ts
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { CliError, UsageError } from './api/errors.js'
import type { Io } from './io.js'

export interface Credential { keyId: string; secret: string }
type Stored = Credential & { savedAt: string }

export const storePath = (io: Pick<Io, 'home'>) => join(io.home, '.quillet', 'credentials')

export function readStore(io: Pick<Io, 'home'>): Record<string, Stored> {
  const path = storePath(io)
  if (!existsSync(path)) return {}
  if (process.platform !== 'win32' && (statSync(path).mode & 0o077) !== 0) {
    throw new CliError(`${path} is readable by others. Run: chmod 600 ${path}`)
  }
  try { return JSON.parse(readFileSync(path, 'utf8')) as Record<string, Stored> }
  catch { throw new CliError(`${path} is not valid JSON. Delete it and run quillet login again.`) }
}

export function writeStore(io: Pick<Io, 'home' | 'now'>, store: Record<string, Stored>): void {
  const path = storePath(io)
  mkdirSync(join(io.home, '.quillet'), { recursive: true, mode: 0o700 })
  writeFileSync(path, JSON.stringify(store, null, 2) + '\n', { mode: 0o600 })
  if (process.platform !== 'win32') statSync(path) // no-op read to surface EACCES early
}

export function parseKey(text: string): Credential {
  const at = text.indexOf(':')
  if (at <= 0 || at === text.length - 1) throw new UsageError('A key is written keyId:secret.')
  return { keyId: text.slice(0, at), secret: text.slice(at + 1) }
}

/** `--key`, then QUILLET_MANAGEMENT_KEY, then the store entry for this API URL. */
export function resolveCredential(io: Pick<Io, 'home' | 'env'>, apiUrl: string, flagKey?: string): Credential | null {
  if (flagKey) return parseKey(flagKey)
  if (io.env.QUILLET_MANAGEMENT_KEY) return parseKey(io.env.QUILLET_MANAGEMENT_KEY)
  const entry = readStore(io)[apiUrl.replace(/\/+$/, '')]
  return entry ? { keyId: entry.keyId, secret: entry.secret } : null
}
```

Note `writeFileSync` with `mode` does not change the mode of an existing file: `chmodSync(path, 0o600)` after writing on POSIX, so a store that was once 0644 is tightened rather than left.

- [ ] **Step 5: output — failing test** (`test/output.test.ts`)

```ts
import { describe, expect, it } from 'vitest'
import { ApiError, UsageError } from '../src/api/errors.js'
import { Printer } from '../src/output.js'
import { fakeIo, stderrOf, stdoutOf } from './helpers/fake-io.js'

const rows = [{ key: 'docs/intro', locale: 'en-US', version: 4 }, { key: 'docs/guides/start', locale: 'en-US', version: 12 }]
const cols = [{ header: 'KEY', value: (r: (typeof rows)[0]) => r.key }, { header: 'LOCALE', value: (r: (typeof rows)[0]) => r.locale }, { header: 'V', value: (r: (typeof rows)[0]) => r.version, align: 'right' as const }]

describe('Printer', () => {
  it('lists as aligned columns with headers, and (none) when empty', () => {
    const io = fakeIo()
    new Printer(io, { json: false, quiet: false, color: false }).list(rows, cols)
    expect(stdoutOf(io)).toBe('KEY                LOCALE  V\ndocs/intro         en-US    4\ndocs/guides/start  en-US   12\n')
    const empty = fakeIo()
    new Printer(empty, { json: false, quiet: false, color: false }).list([], cols)
    expect(stdoutOf(empty)).toBe('(none)\n')
  })
  it('--json prints exactly one JSON document and nothing else on stdout', () => {
    const io = fakeIo()
    const p = new Printer(io, { json: true, quiet: false, color: false })
    p.progress('working')
    p.warn('careful')
    p.list(rows, cols)
    expect(JSON.parse(stdoutOf(io))).toEqual(rows)
    expect(stderrOf(io)).toContain('careful')
    expect(stderrOf(io)).not.toContain('working')
  })
  it('show, done and quiet', () => {
    const io = fakeIo()
    const p = new Printer(io, { json: false, quiet: false, color: false })
    p.show({ slug: 'acme', locales: ['en-US', 'de-DE'], limits: { assetMaxBytes: 1 } })
    p.done('Published docs/intro (en-US) v4.')
    expect(stdoutOf(io)).toBe('slug:     acme\nlocales:  ["en-US","de-DE"]\nlimits:   {"assetMaxBytes":1}\nPublished docs/intro (en-US) v4.\n')
    const q = fakeIo()
    new Printer(q, { json: false, quiet: true, color: false }).done('x')
    expect(stdoutOf(q)).toBe('')
  })
  it('errors: human with fields, json envelope', () => {
    const io = fakeIo()
    new Printer(io, { json: false, quiet: false, color: false }).error(new ApiError('Bad.', { status: 422, code: 'validation_failed', fields: { locale: 'Unknown locale.' } }))
    expect(stderrOf(io)).toBe('Bad.\n  locale: Unknown locale.\n')
    const j = fakeIo()
    new Printer(j, { json: true, quiet: false, color: false }).error(new UsageError('No project.'))
    expect(JSON.parse(stderrOf(j))).toEqual({ error: 'usage', message: 'No project.', fields: {} })
  })
})
```

`error()`'s JSON `error` field: an `ApiError` uses its `code`; `UsageError` → `usage`, `AuthError` → `unauthorized`, `DecisionError` → `decision`, `NetworkError` → `network`, plain `CliError` → `error`.

- [ ] **Step 6: `src/output.ts`** — implement to the test. `list` pads with two spaces between columns, right-aligns `align: 'right'`, converts `null`/`undefined` to `''`; `show` pads keys to the longest plus two; `progress` writes `\r<text>` on a TTY and `<text>\n` otherwise, both only when `!json && !quiet`; colour through `picocolors` only when `flags.color` (the caller sets it from `io.isTTY && !env.NO_COLOR`).

- [ ] **Step 7: main — failing test** (`test/main.test.ts`)

```ts
import { Command } from 'commander'
import { describe, expect, it } from 'vitest'
import { AuthError } from '../src/api/errors.js'
import { run, type CommandGroup } from '../src/main.js'
import { fakeApi } from './helpers/fake-api.js'
import { fakeIo, stderrOf, stdoutOf } from './helpers/fake-io.js'

const env = { QUILLET_API_URL: 'https://cms.test', QUILLET_PROJECT: 'acme', QUILLET_ENV: 'main', QUILLET_MANAGEMENT_KEY: 'qk_1:qs_1' }
const ping: CommandGroup = {
  register(program, ctx) {
    program.command('ping').description('test').action(async () => {
      const me = (await ctx.api().GET('/api/v1/auth/me')).data
      ctx.out.done(`hello ${me?.name}`, { name: me?.name, project: ctx.project(), env: ctx.env() })
    })
    program.command('boom').action(() => { throw new AuthError('nope') })
    program.command('zap').action(async () => { await ctx.confirm('Zap it?'); ctx.out.done('zapped') })
  },
}

describe('run', () => {
  it('parses, builds the context lazily, prints and returns 0', async () => {
    const io = fakeIo({ env, fetch: fakeApi({ 'GET /api/v1/auth/me': () => [200, { id: '1', email: 'a@b', name: 'Ann' }] }).fetch })
    expect(await run(['ping'], io, [ping])).toBe(0)
    expect(stdoutOf(io)).toBe('hello Ann\n')
    const j = fakeIo({ env, fetch: io.fetch })
    expect(await run(['ping', '--json'], j, [ping])).toBe(0)
    expect(JSON.parse(stdoutOf(j))).toEqual({ name: 'Ann', project: 'acme', env: 'main' })
  })
  it('maps errors to exit codes and stderr', async () => {
    const io = fakeIo({ env })
    expect(await run(['boom'], io, [ping])).toBe(4)
    expect(stderrOf(io)).toBe('nope\n')
    const u = fakeIo({ env })
    expect(await run(['nope'], u, [ping])).toBe(2)
    const noKey = fakeIo({ env: { ...env, QUILLET_MANAGEMENT_KEY: undefined } })
    expect(await run(['ping'], noKey, [ping])).toBe(4)
    expect(stderrOf(noKey)).toContain('quillet login for https://cms.test')
    const noProject = fakeIo({ env: { QUILLET_API_URL: 'https://cms.test', QUILLET_MANAGEMENT_KEY: 'a:b' }, fetch: fakeApi({ 'GET /api/v1/auth/me': () => [200, { name: 'x' }] }).fetch })
    expect(await run(['ping'], noProject, [ping])).toBe(2)
  })
  it('confirm: --yes passes, a TTY asks, no TTY refuses', async () => {
    expect(await run(['zap', '--yes'], fakeIo({ env }), [ping])).toBe(0)
    const tty = fakeIo({ env, isTTY: true, confirms: [true] })
    expect(await run(['zap'], tty, [ping])).toBe(0)
    expect(tty.prompts).toEqual(['Zap it?'])
    const declined = fakeIo({ env, isTTY: true, confirms: [false] })
    expect(await run(['zap'], declined, [ping])).toBe(1)
    expect(stderrOf(declined)).toBe('Cancelled.\n')
    const headless = fakeIo({ env })
    expect(await run(['zap'], headless, [ping])).toBe(2)
    expect(stderrOf(headless)).toContain('--yes')
  })
  it('--verbose logs method, path and status to stderr and never a header', async () => {
    const io = fakeIo({ env, fetch: fakeApi({ 'GET /api/v1/auth/me': () => [200, { name: 'x' }] }).fetch })
    await run(['ping', '--verbose'], io, [ping])
    expect(stderrOf(io)).toContain('GET /api/v1/auth/me 200')
    expect(stderrOf(io)).not.toContain('qs_1')
  })
})
```

- [ ] **Step 8: `src/main.ts`**

```ts
import { Command, CommanderError } from 'commander'
import { createApi, type Api } from './api/client.js'
import { AuthError, CliError, UsageError } from './api/errors.js'
import { loadConfig, requireApiUrl, requireEnv, requireProject, type Config } from './config.js'
import { resolveCredential } from './credentials.js'
import type { Io } from './io.js'
import { Printer } from './output.js'

export interface GlobalFlags { apiUrl?: string; project?: string; env?: string; locale?: string; key?: string; json: boolean; yes: boolean; quiet: boolean; verbose: boolean }
export interface Context {
  io: Io
  flags: GlobalFlags
  config(): Config
  api(): Api
  apiUrl(): string
  project(): string
  env(): string
  locale(): string | undefined
  out: Printer
  confirm(question: string): Promise<void>
}
export interface CommandGroup { register(program: Command, ctx: Context): void }

function context(io: Io, flags: GlobalFlags): Context {
  let config: Config | undefined
  let api: Api | undefined
  const out = new Printer(io, { json: flags.json, quiet: flags.quiet, color: io.isTTY && !io.env.NO_COLOR })
  const ctx: Context = {
    io, flags, out,
    config: () => (config ??= loadConfig(flags, io)),
    apiUrl: () => requireApiUrl(ctx.config()),
    project: () => requireProject(ctx.config()),
    env: () => requireEnv(ctx.config()),
    locale: () => ctx.config().locale,
    api: () => {
      if (api) return api
      const apiUrl = ctx.apiUrl()
      const credential = resolveCredential(io, apiUrl, flags.key)
      if (!credential) throw new AuthError(`No credential for ${apiUrl}. Run quillet login for ${apiUrl}, or set QUILLET_MANAGEMENT_KEY.`)
      const fetchImpl: typeof fetch = flags.verbose
        ? async (input, init) => {
            const req = input instanceof Request ? input : new Request(input, init)
            const res = await io.fetch(input, init)
            io.stderr(`${req.method} ${new URL(req.url).pathname} ${res.status}\n`)
            return res
          }
        : io.fetch
      return (api = createApi({ apiUrl, credential, fetch: fetchImpl, version: io.version }))
    },
    confirm: async (question) => {
      if (flags.yes) return
      if (!io.isTTY) throw new UsageError(`${question} Pass --yes to confirm without a terminal.`)
      if (!(await io.confirm(question))) throw new CliError('Cancelled.')
    },
  }
  return ctx
}

export async function run(argv: string[], io: Io, groups?: CommandGroup[]): Promise<number> {
  const program = new Command('quillet')
    .description('The Quillet CMS command line')
    .version(io.version, '-V, --version')
    .option('--api-url <url>').option('--project <slug>').option('--env <key>').option('--locale <locale>')
    .option('--key <keyId:secret>', 'a credential for this run only')
    .option('--json', 'machine-readable output', false).option('--yes', 'skip confirmations', false)
    .option('--quiet', 'no summary line', false).option('--verbose', 'log each request to stderr', false)
    .exitOverride()
    .configureOutput({ writeOut: (s) => io.stdout(s), writeErr: (s) => io.stderr(s) })
    .showHelpAfterError()
  let ctx!: Context
  program.hook('preAction', (cmd) => { ctx = context(io, program.opts<GlobalFlags>()) ; void cmd })
  const list = groups ?? (await import('./commands/index.js')).groups
  // Groups register against a lazily-built context: we hand them a proxy that resolves once preAction ran.
  const lazy = new Proxy({} as Context, { get: (_, prop) => (ctx as unknown as Record<PropertyKey, unknown>)[prop] })
  for (const g of list) g.register(program, lazy)
  try {
    await program.parseAsync(argv, { from: 'user' })
    return 0
  } catch (err) {
    if (err instanceof CommanderError) {
      if (err.code === 'commander.helpDisplayed' || err.code === 'commander.version') return 0
      return 2
    }
    const printer = ctx?.out ?? new Printer(io, { json: argv.includes('--json'), quiet: false, color: false })
    if (err instanceof CliError) { printer.error(err); return err.exitCode }
    printer.error(new CliError(err instanceof Error ? err.message : String(err)))
    return 1
  }
}
```

The `Proxy` exists because commander builds the option values only when parsing, after `register` has run; every `ctx.x` a command reads inside its action resolves against the real context. `Printer.error` for a plain `CliError` prints its message; `UsageError` from commander's own `commander.unknownCommand` etc. returns 2 with commander's help already printed by `showHelpAfterError`.

`src/commands/index.ts` does not exist until Task 7; make the dynamic import tolerant for now: `groups ?? []` when the import fails is wrong (it would hide a broken build). Instead create a placeholder `src/commands/index.ts` in this task exporting `export const groups: CommandGroup[] = []`, which Task 7 replaces. Lanes never touch it.

- [ ] **Step 9: run everything, commit** — `chore: config, credentials, output and the run entry`.

Then create the four lane worktrees from this commit (`git worktree add ../quillet-cli-<lane> -b feat/cli-<lane>` for `verbs-a`, `verbs-b`, `sync`, `backup`), `npm install` in each.

---

### Task 3 (lane `verbs-a`, `feat/cli-verbs-a`): auth, projects, envs, keys, members, folders

Implements the rows of spec §6 for these groups. Each group is one file exporting a `CommandGroup`; each command is one API call plus output. The template below is complete for `auth`; every other command in this task follows it exactly, with the table giving every value.

**Files:**
- Create: `src/commands/auth.ts`, `projects.ts`, `envs.ts`, `keys.ts`, `members.ts`, `folders.ts`
- Test: `test/commands/auth.test.ts`, `projects.test.ts`, `envs.test.ts`, `keys.test.ts`, `members.test.ts`, `folders.test.ts`

**Interfaces:** consumes `Context`, `CommandGroup`, `run` (main.ts), `Printer`, `must`, `readStore`/`writeStore`/`parseKey`, `fakeApi`/`fakeIo`. Produces `export const auth: CommandGroup` etc., one named export per file, matching the file name.

- [ ] **Step 1: `auth` — failing test** (`test/commands/auth.test.ts`)

```ts
import { describe, expect, it } from 'vitest'
import { auth } from '../../src/commands/auth.js'
import { readStore, writeStore } from '../../src/credentials.js'
import { run } from '../../src/main.js'
import { fakeApi } from '../helpers/fake-api.js'
import { fakeIo, stderrOf, stdoutOf } from '../helpers/fake-io.js'

const me = { id: 'u1', email: 'ann@example.test', name: 'Ann' }
const api = () => fakeApi({ 'GET /api/v1/auth/me': ({ headers }) => (headers.get('authorization') === `Basic ${Buffer.from('qk_1:qs_1').toString('base64')}` ? [200, me] : [401, { error: 'unauthorized', message: 'Invalid API key.' }]) })

describe('login', () => {
  it('prompts on a TTY, verifies, stores per api url, and prints who you are', async () => {
    const io = fakeIo({ isTTY: true, answers: ['qk_1', 'qs_1'], fetch: api().fetch })
    expect(await run(['login', '--api-url', 'https://cms.test/'], io, [auth])).toBe(0)
    expect(io.prompts).toEqual(['Key id', 'Secret'])
    expect(readStore(io)['https://cms.test']).toMatchObject({ keyId: 'qk_1', secret: 'qs_1' })
    expect(stdoutOf(io)).toBe('Signed in to https://cms.test as Ann (ann@example.test).\n')
    expect(stdoutOf(io)).not.toContain('qs_1')
  })
  it('takes --key-id and the secret from stdin off a TTY', async () => {
    const io = fakeIo({ stdin: 'qs_1\n', fetch: api().fetch })
    expect(await run(['login', '--api-url', 'https://cms.test', '--key-id', 'qk_1'], io, [auth])).toBe(0)
    expect(readStore(io)['https://cms.test'].secret).toBe('qs_1')
  })
  it('refuses a bad pair without storing it, exit 4', async () => {
    const io = fakeIo({ stdin: 'wrong\n', fetch: api().fetch })
    expect(await run(['login', '--api-url', 'https://cms.test', '--key-id', 'qk_1'], io, [auth])).toBe(4)
    expect(readStore(io)).toEqual({})
    expect(stderrOf(io)).toContain('Invalid API key.')
  })
  it('needs an api url', async () => {
    expect(await run(['login'], fakeIo({ isTTY: true }), [auth])).toBe(2)
  })
})

describe('logout and whoami', () => {
  it('logout removes the entry; whoami prints auth/me and honours --json', async () => {
    const io = fakeIo({ env: { QUILLET_API_URL: 'https://cms.test' }, fetch: api().fetch })
    writeStore(io, { 'https://cms.test': { keyId: 'qk_1', secret: 'qs_1', savedAt: 'x' }, 'https://b.test': { keyId: 'a', secret: 'b', savedAt: 'x' } })
    expect(await run(['whoami'], io, [auth])).toBe(0)
    expect(stdoutOf(io)).toBe('Ann (ann@example.test) at https://cms.test\n')
    const j = fakeIo({ env: { QUILLET_API_URL: 'https://cms.test' }, home: io.home, fetch: api().fetch })
    expect(await run(['whoami', '--json'], j, [auth])).toBe(0)
    expect(JSON.parse(stdoutOf(j))).toEqual(me)
    const l = fakeIo({ env: { QUILLET_API_URL: 'https://cms.test' }, home: io.home })
    expect(await run(['logout'], l, [auth])).toBe(0)
    expect(Object.keys(readStore(l))).toEqual(['https://b.test'])
    expect(stdoutOf(l)).toBe('Signed out of https://cms.test.\n')
  })
})
```

- [ ] **Step 2: `src/commands/auth.ts`**

```ts
import type { CommandGroup } from '../main.js'
import { createApi, must } from '../api/client.js'
import { UsageError } from '../api/errors.js'
import { readStore, writeStore } from '../credentials.js'

export const auth: CommandGroup = {
  register(program, ctx) {
    program
      .command('login')
      .description('store a cli key for an API URL')
      .option('--key-id <id>', 'the key id; the secret is then read from stdin off a terminal')
      .action(async (opts: { keyId?: string }) => {
        const apiUrl = ctx.apiUrl()
        let keyId = opts.keyId
        let secret: string | undefined
        if (ctx.io.isTTY) {
          keyId ??= await ctx.io.prompt({ message: 'Key id' })
          secret = await ctx.io.prompt({ message: 'Secret', secret: true })
        } else {
          if (!keyId) throw new UsageError('Off a terminal, pass --key-id and pipe the secret on stdin.')
          secret = (await ctx.io.readStdin()).trim()
        }
        if (!keyId || !secret) throw new UsageError('A key id and a secret are needed.')
        const probe = createApi({ apiUrl, credential: { keyId, secret }, fetch: ctx.io.fetch, version: ctx.io.version })
        const me = must(await probe.GET('/api/v1/auth/me'))
        const store = readStore(ctx.io)
        store[apiUrl] = { keyId, secret, savedAt: ctx.io.now().toISOString() }
        writeStore(ctx.io, store)
        ctx.out.done(`Signed in to ${apiUrl} as ${me.name} (${me.email}).`, { apiUrl, keyId, user: me })
      })

    program.command('logout').description('forget the stored key for an API URL').action(() => {
      const apiUrl = ctx.apiUrl()
      const store = readStore(ctx.io)
      delete store[apiUrl]
      writeStore(ctx.io, store)
      ctx.out.done(`Signed out of ${apiUrl}.`, { apiUrl })
    })

    program.command('whoami').description('who the credential in force is').action(async () => {
      const me = must(await ctx.api().GET('/api/v1/auth/me'))
      ctx.out.done(`${me.name} (${me.email}) at ${ctx.apiUrl()}`, me)
    })
  },
}
```

`ctx.apiUrl()` strips the trailing slash (Task 2), so `https://cms.test/` and `https://cms.test` share one store entry.

- [ ] **Step 3:** run, lint, typecheck; commit `feat(cli): login, logout and whoami`.

- [ ] **Step 4: the remaining groups.** For each row: the command line, the route, the human output, the `--json` value, and the tests that must exist. Confirmation rows follow §5.4 through `ctx.confirm(...)`. Every list command pages through `nextCursor` until null, requesting `limit=100` where the route takes a limit. Every test file drives `run([...], io, [group])` with `fakeApi` and asserts stdout, the request (method, path, body), and the exit code; plus one test per group for a 401 (exit 4) and for `--json` purity.

`src/commands/projects.ts` — `export const projects`

| Command | Route | Human | JSON |
|---|---|---|---|
| `projects list` | `GET /api/v1/projects` | columns SLUG, NAME, ROLE, LOCALES (joined by `,`) | the array |
| `projects show [slug]` | `GET /api/v1/projects/{project}` (`slug` or `ctx.project()`) | `show` of the view | the view |
| `projects create <slug> --name <name> --locales <a,b> [--default-locale <l>] [--env <key>=main]` | `POST /api/v1/projects` with `{ slug, name, locales, defaultLocale: defaultLocale ?? locales[0], environments: [{ key: env }] }` | `Created project <slug>.` | the view |

Tests: list renders; show without a slug uses the config; create sends the body exactly; a 403 `OWNER_IS_A_PERSON` message is shown followed by the line `Sign in with a personal token to do this.` and exit 4 (this line is printed by `main.ts`'s error printer whenever an `AuthError` message contains `which an API key never has` — add that to `Printer.error` in this lane, since it is the first to need it, and tell the reviewer).

`src/commands/envs.ts` — `export const envs`

| Command | Route | Human | JSON |
|---|---|---|---|
| `envs list` | `GET /projects/{p}/environments` | KEY, NAME, DEFAULT (`yes`/``), CREATED | array |
| `envs show <env>` | `GET /projects/{p}/environments/{env}` | `show` | view |
| `envs create <key> [--name <n>]` | `POST …/environments` `{ key, name: name ?? key }` | `Created environment <key>.` | view |
| `envs delete <env>` | confirm `Delete environment <env> and everything in it?`; `DELETE …/environments/{env}` | `Deleted environment <env>: <documents> documents, <versions> versions, <keys> keys.` from the response | response |

`src/commands/keys.ts` — `export const keys`

| Command | Route | Human | JSON |
|---|---|---|---|
| `keys list` | `GET /projects/{p}/keys` | KEYID, NAME, KIND, SCOPES, ENV (`all` when null), LASTUSED | array |
| `keys create <name> --kind <cli\|delivery> --scopes <a,b> [--env <key>] [--expires <iso>]` | `POST …/keys` | stdout: the secret alone plus `\n`; stderr: `Created <kind> key <keyId> (<name>). The secret is shown once.` | `{ keyId, secret, name, kind, scopes, env, expiresAt }` |
| `keys revoke <keyId>` | confirm; `DELETE …/keys/{keyId}` (the route takes the key's `id`; resolve a `qk_` keyId to the id through `keys list` first) | `Revoked key <keyId>.` | `{ keyId }` |

Tests: create prints only the secret on stdout; `--json` includes it; a delivery key without `--env` is refused by the API's 422 and the `fields` line `env: A delivery key must be bound to an environment.` appears on stderr with exit 1.

`src/commands/members.ts` — `export const members`

| Command | Route | Human | JSON |
|---|---|---|---|
| `members list` | `GET /projects/{p}/members` | EMAIL, NAME, ROLE, USERID | array |
| `members add <email> --role <viewer\|editor\|owner>` | `POST …/members` `{ email, role }` | `Added <email> as <role>.` | view |
| `members remove <userId\|email>` | confirm; resolve an email through `members list`; `DELETE …/members/{userId}` | `Removed <email>.` | `{ userId }` |

`src/commands/folders.ts` — `export const folders`

| Command | Route | Human | JSON |
|---|---|---|---|
| `folders list` | `GET /projects/{p}/folders` | a tree: each folder indented two spaces per depth, `name  (id)` | array |
| `folders create <name> [--parent <id\|path>]` | `POST …/folders` `{ name, parentId }`; a `--parent` that is not an id is resolved as a `/`-separated name path through the list | `Created folder <path>.` | view |
| `folders rename <id> <name>` | `PATCH …/folders/{id}` `{ name }` | `Renamed folder to <name>.` | view |
| `folders delete <id>` | confirm; `DELETE …/folders/{id}` | `Deleted folder <name>.` | `{ id }` |

Also export from `folders.ts`: `export async function resolveFolder(ctx: Context, idOrPath: string): Promise<string>` (an id passes through; a path walks the list; `UsageError` naming the missing segment) — `assets upload --folder` in lane B calls this after merge, so its signature is fixed here.

- [ ] **Step 5:** one commit per group, then hand back for review.

---

### Task 4 (lane `verbs-b`, `feat/cli-verbs-b`): content, publish, schemas, types, assets

**Files:**
- Create: `src/commands/content.ts`, `publish.ts`, `schemas.ts`, `types.ts`, `assets.ts`
- Test: `test/commands/content.test.ts`, `publish.test.ts`, `schemas.test.ts`, `types.test.ts`, `assets.test.ts`

**Interfaces:** consumes as Task 3. `assets upload --folder` needs `resolveFolder` from lane A's `folders.ts`, which does not exist in this worktree: implement `--folder` as an id only in this lane, and leave a one-line `// TODO(task 7): accept a name path via resolveFolder` — Task 7 wires it. Produces `content`, `publish`, `schemas`, `types`, `assets` groups.

- [ ] **Step 1: `content` — failing test** (`test/commands/content.test.ts`); the file layout rules in `content put` are shared with lane C's `sync/layout.ts` conceptually but not in code — this lane infers the type from the extension on its own (`.json` → json, `.md` → md, anything else → text).

```ts
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { content } from '../../src/commands/content.js'
import { run } from '../../src/main.js'
import { fakeApi } from '../helpers/fake-api.js'
import { fakeIo, stderrOf, stdoutOf } from '../helpers/fake-io.js'

const env = { QUILLET_API_URL: 'https://cms.test', QUILLET_PROJECT: 'acme', QUILLET_ENV: 'main', QUILLET_MANAGEMENT_KEY: 'qk_1:qs_1' }
const view = (key: string, over = {}) => ({ key, locale: 'en-US', type: 'md', title: 'Intro', order: 0, tags: [], searchable: true, searchableSource: 'folder', schema: null, effectiveSchema: null, schemaSource: null, preview: null, version: 3, contentHash: 'h', publishedVersion: 2, updatedAt: '2026-09-18T12:00:00.000Z', ...over })

describe('content list', () => {
  it('pages with cursor, filters by prefix and type, prints columns', async () => {
    const pages = [{ items: [view('docs/intro')], nextCursor: 'c1' }, { items: [view('docs/guides/start', { type: 'json' })], nextCursor: null }]
    let n = 0
    const { fetch, calls } = fakeApi({ 'GET /api/v1/projects/acme/envs/main/documents': ({ url }) => { expect(url.searchParams.get('prefix')).toBe('docs/'); return [200, pages[n++]] } })
    const io = fakeIo({ env, fetch })
    expect(await run(['content', 'list', 'docs/', '--type', 'md'], io, [content])).toBe(0)
    expect(calls).toHaveLength(2)
    expect(stdoutOf(io)).toBe('KEY                LOCALE  TYPE  V  PUBLISHED  TITLE\ndocs/intro         en-US   md    3  2          Intro\ndocs/guides/start  en-US   json  3  2          Intro\n')
  })
})

describe('content get / put / delete', () => {
  it('get prints the body raw (json pretty, md as text) and --meta prints the view', async () => {
    const { fetch } = fakeApi({ 'GET /api/v1/projects/acme/envs/main/documents/*': ({ path }) => [200, path.endsWith('docs/intro') ? { ...view('docs/intro'), content: '# Hi' } : { ...view('landing/hero', { type: 'json' }), content: { title: 'T' } }] })
    const md = fakeIo({ env, fetch })
    expect(await run(['content', 'get', 'docs/intro'], md, [content])).toBe(0)
    expect(stdoutOf(md)).toBe('# Hi')
    const js = fakeIo({ env, fetch })
    expect(await run(['content', 'get', 'landing/hero'], js, [content])).toBe(0)
    expect(stdoutOf(js)).toBe('{\n  "title": "T"\n}\n')
    const meta = fakeIo({ env, fetch })
    expect(await run(['content', 'get', 'docs/intro', '--meta', '--json'], meta, [content])).toBe(0)
    expect(JSON.parse(stdoutOf(meta)).key).toBe('docs/intro')
  })
  it('put infers the type from the extension, sends metadata flags, and honours --if-match', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'quillet-put-'))
    writeFileSync(join(dir, 'hero.json'), '{"title":"T"}')
    writeFileSync(join(dir, 'intro.md'), '# Hi')
    const { fetch, calls } = fakeApi({ 'PUT /api/v1/projects/acme/envs/main/documents/*': ({ body }) => [200, view('x', { version: 4, ...(body as object) })] })
    const io = fakeIo({ env, fetch })
    expect(await run(['content', 'put', 'landing/hero', '--file', join(dir, 'hero.json'), '--title', 'Hero', '--tags', 'a,b', '--schema', 'hero', '--message', 'm', '--locale', 'de-DE', '--if-match', 'abc'], io, [content])).toBe(0)
    expect(calls[0].path).toBe('/api/v1/projects/acme/envs/main/documents/landing/hero')
    expect(calls[0].body).toEqual({ type: 'json', content: { title: 'T' }, title: 'Hero', tags: ['a', 'b'], schema: 'hero', message: 'm' })
    expect(calls[0].headers.get('if-match')).toBe('W/"abc"')
    expect(stdoutOf(io)).toBe('Saved landing/hero (de-DE) v4.\n')
    const md = fakeIo({ env, fetch })
    await run(['content', 'put', 'docs/intro', '--file', join(dir, 'intro.md')], md, [content])
    expect(calls[1].body).toEqual({ type: 'md', content: '# Hi' })
  })
  it('delete confirms and prints referrers on 409 in_use', async () => {
    const { fetch } = fakeApi({
      'DELETE /api/v1/projects/acme/envs/main/documents/*': () => [409, { error: 'in_use', message: 'This document is in use.' }],
      'GET /api/v1/projects/acme/envs/main/references/*': () => [200, { usedBy: [{ key: 'landing/home', locale: 'en-US', path: 'hero' }] }],
    })
    const io = fakeIo({ env, fetch })
    expect(await run(['content', 'delete', 'docs/intro', '--yes'], io, [content])).toBe(3)
    expect(stderrOf(io)).toBe('This document is in use.\n  landing/home (en-US) at hero\n')
    expect(await run(['content', 'delete', 'docs/intro'], fakeIo({ env, fetch }), [content])).toBe(2)
  })
})

describe('content versions / restore / refs', () => {
  it('versions lists newest first; restore writes the chosen body as a draft', async () => {
    const versions = { items: [{ number: 3, contentHash: 'h3', message: null, createdBy: 'user:1', createdAt: '2026-09-18T12:00:00.000Z', publishedAt: null, body: '# v3' }, { number: 2, contentHash: 'h2', message: 'two', createdBy: 'user:1', createdAt: '2026-09-17T12:00:00.000Z', publishedAt: '2026-09-17T13:00:00.000Z', body: '# v2' }], nextCursor: null }
    const { fetch, calls } = fakeApi({
      'GET /api/v1/projects/acme/envs/main/versions/*': () => [200, versions],
      'PUT /api/v1/projects/acme/envs/main/documents/*': ({ body }) => [200, view('docs/intro', { version: 4, ...(body as object) })],
    })
    const io = fakeIo({ env, fetch })
    expect(await run(['content', 'versions', 'docs/intro'], io, [content])).toBe(0)
    expect(stdoutOf(io)).toBe('V  CREATED               BY      PUBLISHED  MESSAGE\n3  2026-09-18T12:00:00Z  user:1             \n2  2026-09-17T12:00:00Z  user:1  yes        two\n')
    const r = fakeIo({ env, fetch })
    expect(await run(['content', 'restore', 'docs/intro', '--version', '2'], r, [content])).toBe(0)
    const put = calls.find((c) => c.method === 'PUT')!
    expect(put.body).toEqual({ type: 'md', content: '# v2', message: 'Restored v2' })
    expect(stdoutOf(r)).toBe('Restored docs/intro (en-US) v2 as v4.\n')
  })
})
```

The `CREATED` column prints the instant to the second in UTC (`2026-09-18T12:00:00Z`). `restore` learns the document's `type` from `GET documents/*key` (`--meta` view) before the `PUT`; add that route to the fake in the test (`view('docs/intro')`).

- [ ] **Step 2: `src/commands/content.ts`** — implement to the test. Keys go into the path unencoded segment by segment (`/documents/${key}`); `locale` from `--locale` or `ctx.locale()` as a query parameter when set. `--if-match <hash>` sends `If-Match: W/"<hash>"`. `delete` catches an `ApiError` with `code === 'in_use'`, fetches `references/*key`, prints `  <key> (<locale>) at <path>` per entry to stderr after the message, and rethrows (exit 3). `refs <key>` prints the same list to stdout with columns KEY, LOCALE, PATH.

- [ ] **Step 3:** commit `feat(cli): content commands`.

- [ ] **Step 4: the remaining groups**, tables as in Task 3.

`src/commands/publish.ts` — `export const publish`

| Command | Route | Human | JSON |
|---|---|---|---|
| `publish <keys…> [--impact]` | for each key `GET …/publish-impact/{key}` (locale from flags); then `POST …/publish` `{ documents: keys.map((key) => ({ key, locale })) }` | impact first: one line per affected live document `<key> (<locale>): <what>` from the view's list, then `Publish N documents?` confirmation (TTY only; `--yes` skips; off a TTY with no `--yes` the publish proceeds — publishing is not destructive), then one line per result `Published <key> (<locale>) v<n>.` or `Unchanged <key> (<locale>).`; `--impact` stops after the impact list, exit 0 | `{ impact: [...], results: [...] }` or `{ impact }` |
| `unpublish <keys…>` | confirm `Unpublish N documents?`; `POST …/unpublish` | one line per result | results |

Read `PublishImpactView`, `PublishResponse`, `PublishResult`, `PublishBlocker` in `src/api/schema.ts` for the exact fields; a `PublishBlocker` (a document that cannot be published) is printed as `Cannot publish <key>: <reason>` and the command exits 1 without posting when any exists.

`src/commands/schemas.ts` — `export const schemas`

| Command | Route | Human | JSON |
|---|---|---|---|
| `schemas list` | `GET …/schemas` | NAME, TITLE, DRAFT (`version`), PUBLISHED (`publishedVersion`), DOCS, FIELDS, KIND (`singleton`/`page`/``) | items |
| `schemas validate <name> [--published]` | `POST …/schemas/{name}/validate?mode=current|published` | one line per failing document `<key> (<locale>): <first error>`; summary `<n> of <total> documents fail.`; exit 1 when any fail | the response |

`src/commands/types.ts` — `export const types`: `types [--out <file>=quillet.d.ts] [--draft]` — port the SDK's `generateTypes` verbatim (`ETAG_HEADER_PREFIX`, `If-None-Match` from the first line, 304 → `<out> is up to date`, 200 → `wrote <out>`), reading the route through `ctx.api()` with `parseAs: 'text'` and the credential the context resolved. JSON: `{ out, changed }`.

`src/commands/assets.ts` — `export const assets`

| Command | Route | Human | JSON |
|---|---|---|---|
| `assets list [--q] [--mime <m>…] [--folder <id\|root>] [--visibility]` | `GET /projects/{p}/assets` paged | ID, NAME, MIME, SIZE (`1.2 MB` style), VISIBILITY, DIMENSIONS (`1200×800` or ``), CREATED; footer line `<n> files, <used> of <quota>` from `usage` (stderr) | items |
| `assets show <id>` | `GET …/assets/{id}` | `show` (the `url` included) | view |
| `assets upload <file…> [--private] [--alt <t>] [--folder <id>]` | `POST …/assets` multipart per file, sequentially: parts `file` (with the file's basename), `alt`, `visibility` (`private` when `--private`), `folder` | `Uploaded <name> as <id> (<size>).` per file | array of views |
| `assets update <id> [--name] [--alt] [--visibility public\|private] [--folder <id\|root>]` | `PATCH …/assets/{id}` with only the given fields | `Updated <name>.` | view |
| `assets delete <id>` | confirm; `DELETE …/assets/{id}`; on 409 `in_use` fetch `…/assets/{id}/references` and print `  <key> (<locale>) at <path>` lines | `Deleted <name>.` | `{ id }` |
| `assets download <id> [--out <path>]` | `GET …/assets/{id}` for the view, then `ctx.io.fetch(view.url)` streamed to `--out` or the asset's `name` in cwd; refuse to overwrite an existing file without `--yes`; verify `sha256` against the view and delete the file on mismatch | `Downloaded <name> (<size>) to <path>.` | `{ id, path, size, sha256 }` |

Upload builds a `FormData` with a `Blob` from `readFileSync` (files over 100 MB are refused with `UsageError` before reading: the API's own limit is smaller). Tests: upload sends `multipart/form-data` with the four parts (inspect `body` as `FormData` in the fake); download writes bytes and verifies the hash (a fake `url` on `cms.test` answered by the same `fakeApi` with a `Uint8Array`); delete's 409 prints the users.

- [ ] **Step 5:** one commit per group, then hand back for review.

---

### Task 5 (lane `sync`, `feat/cli-sync`): layout, lock, diff, push, pull, and the sync commands

Implements spec §7, which takes the CMS design §7.1–7.3 as written. Read those three CMS sections first (`quillet-cms/docs/superpowers/specs/2026-09-09-quillet-cms-design.md`); the routes are `POST …/sync/diff` and `POST …/sync/bulk` (shapes in `src/api/schema.ts`: `DiffResponse`, `DiffResult`, `BulkResponse`, `BulkResult`, `BaseMismatch`).

**Files:**
- Create: `src/sync/layout.ts`, `src/sync/lock.ts`, `src/sync/diff.ts`, `src/sync/push.ts`, `src/sync/pull.ts`, `src/commands/sync.ts`
- Test: `test/sync/layout.test.ts`, `lock.test.ts`, `diff.test.ts`, `push.test.ts`, `pull.test.ts`, `test/commands/sync.test.ts`

**Interfaces (produces):**
```ts
// layout.ts
export type DocType = 'json' | 'md' | 'text'
export interface LocalDoc { key: string; locale: string; type: DocType; path: string; metaPath: string | null }
export interface Meta { title?: string | null; order?: number; tags?: string[]; schema?: string | null; searchable?: boolean | null }
export function pathFor(contentDir: string, key: string, locale: string, type: DocType): string   // <contentDir>/<key>.<locale>.<json|md|txt>; _index stays _index
export function metaPathFor(contentDir: string, key: string, locale: string): string             // <contentDir>/<key>.<locale>.meta.json
export function parsePath(contentDir: string, path: string): { key: string; locale: string; type: DocType } | null   // null for a file that is not a document (a .meta.json, a stray)
export function inScope(key: string, locale: string, scope: SyncScope[]): boolean
export function scanLocal(contentDir: string, scope: SyncScope[]): { docs: LocalDoc[]; ignored: string[] }   // sorted by key then locale
export function readBody(doc: LocalDoc): unknown        // json parsed, md/text as the string
export function writeDoc(contentDir: string, key: string, locale: string, type: DocType, body: unknown, meta: Meta | null): string
export function canonical(value: unknown): string        // the CMS's canonical JSON, verbatim
export function contentHash(body: unknown): string       // sha256 hex over canonical(body)
// lock.ts
export type Lock = Record<string /* `${key}\t${locale}` */, { version: number; hash: string }>
export const LOCK_FILE = 'quillet.lock'
export function readLock(dir: string): Lock              // {} when absent; CliError on bad JSON
export function writeLock(dir: string, lock: Lock): void // keys sorted, 2-space JSON, trailing newline
export function lockKey(key: string, locale: string): string
// diff.ts
export type Verdict = 'unchanged' | 'local-change' | 'remote-change' | 'conflict' | 'new-local' | 'missing-local'
export interface DiffEntry { key: string; locale: string; status: Verdict; localHash: string | null; remoteVersion: number | null; remoteHash: string | null; lock: { version: number; hash: string } | null }
export interface DiffReport { entries: DiffEntry[]; ignored: string[]; counts: Record<Verdict, number> }
export async function diff(api: Api, project: string, env: string, contentDir: string, scope: SyncScope[], lock: Lock): Promise<DiffReport>
// push.ts
export interface PushPlan { upserts: Array<{ key: string; locale: string; type: DocType; content: unknown; meta: Meta | null; baseHash: string | null }>; deletions: Array<{ key: string; locale: string; baseHash: string | null }>; conflicts: DiffEntry[]; skipped: DiffEntry[] }
export function plan(report: DiffReport, contentDir: string, options: { allowDelete: boolean; force: boolean }): PushPlan
export async function push(api: Api, project: string, env: string, scope: SyncScope[], planned: PushPlan, lock: Lock): Promise<{ results: BulkResult[]; lock: Lock }>   // batches of 500; a 409 base_mismatch throws DecisionError listing conflicts; lock updated from results
// pull.ts
export async function pull(api: Api, project: string, env: string, contentDir: string, scope: SyncScope[], locales: string[], lock: Lock, options: { force: boolean }): Promise<{ written: string[]; kept: DiffEntry[]; removed: string[]; lock: Lock }>
// commands/sync.ts
export const sync: CommandGroup   // init, pull, push, diff, status
```

- [ ] **Step 1: layout — failing test** (`test/sync/layout.test.ts`)

```ts
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { canonical, contentHash, inScope, metaPathFor, parsePath, pathFor, readBody, scanLocal, writeDoc } from '../../src/sync/layout.js'

describe('paths', () => {
  it('maps key, locale and type to a file and back', () => {
    expect(pathFor('content', 'docs/guides/start', 'en-US', 'md')).toBe(join('content', 'docs', 'guides', 'start.en-US.md'))
    expect(pathFor('content', 'landing/hero', 'de-DE', 'json')).toBe(join('content', 'landing', 'hero.de-DE.json'))
    expect(pathFor('content', 'notes', 'en-US', 'text')).toBe(join('content', 'notes.en-US.txt'))
    expect(pathFor('content', 'docs/_index', 'en-US', 'json')).toBe(join('content', 'docs', '_index.en-US.json'))
    expect(metaPathFor('content', 'docs/intro', 'en-US')).toBe(join('content', 'docs', 'intro.en-US.meta.json'))
    expect(parsePath('content', join('content', 'docs', 'guides', 'start.en-US.md'))).toEqual({ key: 'docs/guides/start', locale: 'en-US', type: 'md' })
    expect(parsePath('content', join('content', 'docs', 'intro.en-US.meta.json'))).toBeNull()
    expect(parsePath('content', join('content', 'README'))).toBeNull()
    expect(parsePath('content', join('content', 'docs', 'Bad Name.en-US.md'))).toBeNull()
  })
})

describe('inScope', () => {
  it('honours prefixes and locale narrowing', () => {
    const scope = [{ prefix: 'docs/' }, { prefix: 'landing/', locales: ['en-US'] }]
    expect(inScope('docs/intro', 'de-DE', scope)).toBe(true)
    expect(inScope('landing/hero', 'en-US', scope)).toBe(true)
    expect(inScope('landing/hero', 'de-DE', scope)).toBe(false)
    expect(inScope('blog/post', 'en-US', scope)).toBe(false)
    expect(inScope('docs', 'en-US', scope)).toBe(false)
  })
})

describe('scan, read, write', () => {
  it('scans the content dir into sorted docs and reports strays', () => {
    const root = mkdtempSync(join(tmpdir(), 'quillet-layout-'))
    const dir = join(root, 'content')
    mkdirSync(join(dir, 'docs'), { recursive: true }); mkdirSync(join(dir, 'blog'), { recursive: true })
    writeFileSync(join(dir, 'docs', 'intro.en-US.md'), '# Hi')
    writeFileSync(join(dir, 'docs', 'intro.en-US.meta.json'), '{"title":"Intro","order":2}')
    writeFileSync(join(dir, 'docs', 'a.en-US.json'), '{"b":1,"a":[1,2]}')
    writeFileSync(join(dir, 'blog', 'p.en-US.md'), 'x')
    writeFileSync(join(dir, 'notes.txt'), 'x')
    const { docs, ignored } = scanLocal(dir, [{ prefix: 'docs/' }])
    expect(docs.map((d) => [d.key, d.locale, d.type, d.metaPath !== null])).toEqual([['docs/a', 'en-US', 'json', false], ['docs/intro', 'en-US', 'md', true]])
    expect(ignored.map((p) => p.replace(dir + '/', ''))).toEqual(['blog/p.en-US.md', 'notes.txt'])
    expect(readBody(docs[0])).toEqual({ b: 1, a: [1, 2] })
    expect(readBody(docs[1])).toBe('# Hi')
    const written = writeDoc(dir, 'docs/new', 'de-DE', 'json', { z: 1 }, { title: 'N' })
    expect(written).toBe(join(dir, 'docs', 'new.de-DE.json'))
    expect(scanLocal(dir, [{ prefix: 'docs/' }]).docs.map((d) => d.key)).toEqual(['docs/a', 'docs/intro', 'docs/new'])
  })
})

describe('canonical and contentHash', () => {
  it('matches the CMS rule: sorted object keys, ordered arrays, undefined token', () => {
    expect(canonical({ b: 1, a: [2, { d: 1, c: 2 }] })).toBe('{"a":[2,{"c":2,"d":1}],"b":1}')
    expect(canonical(undefined)).toBe('undefined')
    expect(canonical('undefined')).toBe('"undefined"')
    expect(canonical(null)).toBe('null')
    // Pinned digests, computed once with the CMS's content-hash.ts:
    expect(contentHash('# Hi')).toBe('<fill in: sha256 hex of the string "\\"# Hi\\"">')
    expect(contentHash({ title: 'T' })).toBe('<fill in: sha256 hex of {"title":"T"}>')
  })
})
```

The two pinned digests: compute them before writing the test with the CMS's own function, so the value comes from the source of truth rather than from this implementation — from the CMS checkout run `node -e "const {contentHash}=await import('./apps/api/dist/documents/content-hash.js');console.log(contentHash('# Hi'), contentHash({title:'T'}))" --input-type=module` after `npm run build -w apps/api`, or `npx tsx -e` against the `.ts` source, and paste the two hex strings in place of the `<fill in>` markers. Record in the report which command produced them.

- [ ] **Step 2: `src/sync/layout.ts`** — `canonical`/`contentHash` copied verbatim from the CMS's `apps/api/src/documents/content-hash.ts` (attribute it in a comment). `pathFor` splits the key on `/`, the last segment gets `.<locale>.<ext>`; `parsePath` accepts only `[a-z0-9][a-z0-9_-]*` segments, a locale matching `^[a-z]{2,3}-(?:[A-Z]{2}|\d{3})$`, and one of the three extensions, and returns `null` for `.meta.json`. `scanLocal` walks recursively (`readdirSync` with `withFileTypes`, sorted), classifies each file with `parsePath` and `inScope`, pairs a `.meta.json` with its document (a meta without a document is a stray), and returns `ignored` paths for anything not in scope. `writeDoc` creates directories, writes JSON with two-space indent and a trailing newline, md/text as-is, and writes or removes the meta sidecar (removed when `meta` is null or every field is unset).

- [ ] **Step 3: lock — test and implementation.** Test: round trip; keys sorted on write regardless of insertion order; absent → `{}`; bad JSON → `CliError` naming the file; `lockKey('a','b') === 'a\tb'`. Implement with `JSON.stringify(Object.fromEntries(sorted), null, 2) + '\n'`.

- [ ] **Step 4: diff — failing test** (`test/sync/diff.test.ts`): build a temp content dir with three files and a lock, answer `POST …/sync/diff` from the fake with a mix of the six verdicts, and assert: the request body is `{ scope, documents: [{ key, locale, hash, lockHash, lockVersion }] }` with `lockHash`/`lockVersion` omitted for a doc absent from the lock; every entry the API answered appears in `entries` with the local hash filled in; `ignored` lists strays; `counts` totals. Also assert the request carries no document outside the scope even if such a file exists.

`src/sync/diff.ts`:
```ts
export async function diff(api: Api, project: string, env: string, contentDir: string, scope: SyncScope[], lock: Lock): Promise<DiffReport> {
  const { docs, ignored } = scanLocal(contentDir, scope)
  const localHash = new Map(docs.map((d) => [lockKey(d.key, d.locale), contentHash(readBody(d))]))
  const documents = docs.map((d) => {
    const entry = lock[lockKey(d.key, d.locale)]
    return { key: d.key, locale: d.locale, hash: localHash.get(lockKey(d.key, d.locale))!, ...(entry ? { lockHash: entry.hash, lockVersion: entry.version } : {}) }
  })
  const res = must(await api.POST('/api/v1/projects/{project}/envs/{env}/sync/diff', { params: { path: { project, env } }, body: { scope, documents } }))
  const entries: DiffEntry[] = res.results.map((r) => ({ key: r.key, locale: r.locale, status: r.status, localHash: localHash.get(lockKey(r.key, r.locale)) ?? null, remoteVersion: r.remoteVersion, remoteHash: r.remoteHash, lock: lock[lockKey(r.key, r.locale)] ?? null }))
  entries.sort((a, b) => a.key.localeCompare(b.key) || a.locale.localeCompare(b.locale))
  const counts = Object.fromEntries((['unchanged', 'local-change', 'remote-change', 'conflict', 'new-local', 'missing-local'] as Verdict[]).map((v) => [v, entries.filter((e) => e.status === v).length])) as Record<Verdict, number>
  return { entries, ignored, counts }
}
```

Documents the lock knows but the working copy no longer holds must still be sent so the server can answer `missing-local`: include, for every lock entry inside the scope with no local file, `{ key, locale, hash: entry.hash, lockHash: entry.hash, lockVersion: entry.version }` — the CMS design's table reads "missing locally" from the lock's point of view. Test that case explicitly.

- [ ] **Step 5: push — failing test** (`test/sync/push.test.ts`): `plan()` maps verdicts exactly per the CMS design §7.3 table — `local-change` and `new-local` → upserts (`baseHash` = lock hash or `null`), `missing-local` → deletion only with `allowDelete` (else `skipped`), `conflict` → `conflicts` (with `force`, → upsert with `baseHash: null`), `remote-change` and `unchanged` → `skipped`; a plan with conflicts and no force is refused by `push` before any request (`DecisionError` listing them, exit 3). `push()` sends `{ scope, documents: [ {key, locale, type, content, title, order, tags, schema, searchable, baseHash}, …, { key, locale, delete: true, baseHash } ] }` — read the exact bulk item shape (upsert vs deletion) from `src/api/schema.ts` and match it — in batches of 500, updates the lock from each `BulkResult` (`created`/`updated`/`unchanged` → `{ version, hash: contentHash(content) }`; `deleted`/`not-found` → entry removed), and on a 409 `base_mismatch` throws `DecisionError` with one line per conflict (`<key> (<locale>): server is at v<remoteVersion>`) and leaves the lock untouched (the API guarantees nothing was applied). Test all of it with the fake, including two batches for 501 documents.

- [ ] **Step 6: pull — failing test** (`test/sync/pull.test.ts`): the fake answers `GET …/documents?prefix=&locale=` pages and `GET …/documents/*` bodies; `pull` writes every in-scope document per locale (`locales` = the scope entry's locales or all the project's locales, which the command fetches from `projects show`), writes meta sidecars when the view has a title/order/tags/schema/searchable that differ from defaults, updates the lock from the view's `version` and `contentHash` (asserting `contentHash(body) === view.contentHash` and throwing `CliError` naming the key when they differ — this is the hash-rule guard), leaves a locally changed file alone and reports it under `kept` unless `force`, and removes a local file whose key the server no longer has only with `force` (else reports it). Folder `_index` documents are pulled by key for every folder the listing implies (`GET …/documents/<folder>/_index`, 404 tolerated).

- [ ] **Step 7: commands — failing test** (`test/commands/sync.test.ts`) then `src/commands/sync.ts`:

| Command | Behaviour | Exit |
|---|---|---|
| `init [--content-dir <dir>] [--scope <prefix>…] [--locales <a,b>]` | requires apiUrl+project+env (prompts for missing ones on a TTY, `UsageError` otherwise); refuses when the config already has `sync` (`Already set up; edit sync in .quilletrc`); refuses when `contentDir` exists and holds files outside the scope, naming them; writes the `sync` section with `writeConfigFile`; creates `contentDir`; runs `pull` | 0 |
| `diff` | prints, grouped by verdict in the order `conflict, local-change, new-local, missing-local, remote-change`, one line `<key> (<locale>)` each, then `ignored` files as warnings on stderr, then a summary `N changed locally, M on the server, K conflicts, U unchanged.`; JSON: the `DiffReport` | 3 with conflicts, else 0 |
| `status` | the summary line only (JSON: `counts`) | same |
| `push [--dry-run] [--force] [--allow-delete] [--publish]` | plan; `--dry-run` prints the plan (`+ create`, `~ update`, `- delete`, `! conflict`, `. skipped` lines) and stops; else pushes, writes the lock, prints one line per result; `--publish` then publishes the created/updated set through `POST …/publish` | 3 on conflicts or base mismatch |
| `pull [--force]` | pulls; prints written/kept/removed | 0 |

Each command reads `ctx.config().sync` through `requireSync`, resolves `contentDir` against the config file's directory (not cwd), and uses `ctx.project()`/`ctx.env()`.

- [ ] **Step 8:** commits per module; hand back for review.

---

### Task 6 (lane `backup`, `feat/cli-backup`): archive, export, lossy restore

Implements spec §8. The format in §8.1 is frozen; the CMS import route will consume it.

**Files:**
- Create: `src/backup/archive.ts`, `src/backup/export.ts`, `src/backup/restore.ts`, `src/commands/backup.ts`
- Test: `test/backup/archive.test.ts`, `export.test.ts`, `restore.test.ts`, `test/commands/backup.test.ts`

**Interfaces (produces):**
```ts
// archive.ts
export interface Manifest { format: 1; cli: string; apiUrl: string; project: string; createdAt: string; counts: { environments: number; documents: number; versions: number; assets: number; bytes: number }; skipped: Array<{ what: string; reason: string }> }
export interface ArchivedDocument { document: DocumentView; published: number | null; versions: Array<VersionView & { body: unknown }> }
export interface ArchiveWriter { file(path: string, content: string | Uint8Array): Promise<void>; finish(manifest: Manifest): Promise<string> /* the archive path */ }
export function openWriter(out: string, kind: 'dir' | 'tgz'): ArchiveWriter     // a dir writes files directly; tgz stages in a temp dir and packs on finish
export interface ArchiveReader { manifest(): Promise<Manifest>; json<T>(path: string): Promise<T>; bytes(path: string): Promise<Uint8Array>; list(prefix: string): Promise<string[]> }
export function openReader(path: string): Promise<ArchiveReader>                 // detects dir vs tgz (magic bytes 1f 8b); a tgz is extracted to a temp dir
export function documentPath(env: string, key: string, locale: string): string   // envs/<env>/documents/<key>.<locale>.json
// export.ts
export interface ExportOptions { envs?: string[]; assets: boolean; concurrency: number; progress?: (line: string) => void }
export async function exportProject(api: Api, io: Pick<Io, 'fetch' | 'now' | 'version'>, apiUrl: string, project: string, writer: ArchiveWriter, options: ExportOptions): Promise<Manifest>
// restore.ts
export interface RestorePlan { assets: Array<{ id: string; name: string; sha256: string; action: 'reuse' | 'upload'; existingId?: string }>; documents: Array<{ env: string; key: string; locale: string; version: number; published: boolean }>; folders: string[] }
export async function planRestore(api: Api, project: string, env: string, reader: ArchiveReader): Promise<RestorePlan>
export async function restore(api: Api, io: Pick<Io, 'fetch'>, project: string, env: string, reader: ArchiveReader, planned: RestorePlan, options: { publish: boolean; progress?: (line: string) => void }): Promise<{ uploaded: number; reused: number; created: number; updated: number; unchanged: number; published: number }>
export function rewriteAssetPointers(body: unknown, map: Map<string, string>): unknown   // every { "$asset": old } → new, at any depth
// commands/backup.ts
export const backup: CommandGroup    // backup, restore
```

- [ ] **Step 1: archive — test and implementation.** Test: write three files and a manifest into a dir writer, read them back through the reader; the same through a tgz (pack with `tar` 7's `create({ gzip: true, cwd: staging, file })`, extract with `extract`); `documentPath('main', 'docs/intro', 'en-US') === 'envs/main/documents/docs/intro.en-US.json'`; `list('assets/')` returns sorted paths; a reader on a file that is neither is a `CliError`.

- [ ] **Step 2: export — failing test** (`test/backup/export.test.ts`) with a fake API for one project, two environments, two locales, three documents (one `_index`, one `_schemas/hero`), two versions each, two assets (one private with a signed `url`). Assert the manifest counts, every file path in the archive, the `published` number per document (from the view's `publishedVersion`), versions newest first with bodies, `assets/index.json` without `url` and sorted by id, asset bytes verified by sha256 (a wrong hash from the fake fails the export with `CliError` naming the asset), and that `keys.json`/`members.json` are absent with `skipped` naming them when the fake answers 403 to those routes. Concurrency: assert at most 4 document fetches in flight (count in the fake as the SDK's walk test did).

`export.ts`, the walk in order: `project.json` (`GET /projects/{p}`), `environments.json`, `folders.json`, then per environment (all from `environments.json` or `options.envs`): for each project locale, page `GET …/documents?locale=&limit=100`; the union of keys implies folders → fetch each `<folder>/_index` per locale (404 tolerated); `GET …/schemas` names → fetch `_schemas/<name>` per locale (404 tolerated); for every (key, locale) fetch `GET …/versions/{key}?locale=&bodies=1&limit=100` paged and the view for `published` (`publishedVersion`); write `documentPath`. Then assets: page `GET /projects/{p}/assets?limit=100`, write `assets/index.json` (strip `url`), and unless `--no-assets` fetch each `url` with `io.fetch` (no auth header: the URL is public or signed), verify sha256, write `assets/<id>`. Then `keys.json` and `members.json`, catching `AuthError` into `skipped`. Finish with the manifest. `progress` is called with one line per environment and every 50 documents.

- [ ] **Step 3: restore — failing test** (`test/backup/restore.test.ts`): from an archive built by the export test's fixtures, `planRestore` against a fake target that already holds one of the two assets (same sha256, different id) yields `reuse` for it and `upload` for the other; `rewriteAssetPointers` rewrites nested pointers and leaves everything else; `restore` uploads the one asset (multipart), pushes the documents in `sync/bulk` batches with rewritten bodies, no `baseHash`, and the archived `title/order/tags/schema/searchable` and `message: 'Restored from backup <createdAt>'`, and with `publish: true` posts `publish` for exactly the documents whose `published` was non-null. `_schemas/` documents are pushed first, in a batch of their own, so bodies bound to them validate. Folders: recreate the archived folder names under the target (by name path; `folders.json` gives parent ids → rebuild paths) before uploading assets into them.

- [ ] **Step 4: commands** (`test/commands/backup.test.ts`, `src/commands/backup.ts`):

| Command | Behaviour |
|---|---|
| `backup [--out <path>] [--dir] [--env <key>…] [--no-assets]` | default out `quillet-<project>-<YYYYMMDD-HHmmss>.tgz` in cwd (or a directory of that name with `--dir`); refuses to overwrite without `--yes`; runs `exportProject` with progress to stderr; prints `Backed up <project> to <path>: <environments> environments, <documents> documents, <versions> versions, <assets> assets (<bytes>).` and, when `skipped` is non-empty, `Skipped: keys (reason), members (reason).` as a warning; JSON: the manifest plus `path` |
| `restore <archive> [--env <target>] [--publish] [--dry-run]` | opens the reader; the archive's `project` need not match the target; builds the plan; prints it (`<n> assets to upload, <m> to reuse; <k> documents to create or update; publish <p>`) and the sentence `Version history, asset ids and timestamps are not restored by this command.`; `--dry-run` stops (exit 0); else `ctx.confirm('Restore into <project>/<env>?')`; runs; prints the counts; JSON: the counts |

- [ ] **Step 5:** commits per module; hand back for review.

---

### Task 7 (integration, on `feat/cli`): wiring, bin, README, CI, integration suite

After lanes 3–6 are reviewed and merged with `--no-ff`.

**Files:**
- Create: `src/commands/index.ts` (replace the placeholder), `src/cli.ts`, `README.md`, `.github/workflows/ci.yml`, `.github/workflows/publish.yml`, `test/integration/cli.integration.test.ts`
- Modify: `src/commands/assets.ts` (`--folder` accepts a name path through `resolveFolder`), `src/output.ts` if the personal-token hint from Task 3 is not there yet

- [ ] **Step 1: `src/commands/index.ts`**

```ts
import type { CommandGroup } from '../main.js'
import { assets } from './assets.js'
import { auth } from './auth.js'
import { backup } from './backup.js'
import { content } from './content.js'
import { envs } from './envs.js'
import { folders } from './folders.js'
import { keys } from './keys.js'
import { members } from './members.js'
import { projects } from './projects.js'
import { publish } from './publish.js'
import { schemas } from './schemas.js'
import { sync } from './sync.js'
import { types } from './types.js'

/** Registration order is help order. */
export const groups: CommandGroup[] = [auth, projects, envs, content, publish, schemas, types, assets, folders, keys, members, sync, backup]
```

`src/cli.ts`:
```ts
#!/usr/bin/env node
import { createRequire } from 'node:module'
import { realIo } from './io.js'
import { run } from './main.js'

const { version } = createRequire(import.meta.url)('../package.json') as { version: string }
run(process.argv.slice(2), realIo(version)).then((code) => process.exit(code))
```

Test `test/exports.test.ts`: `run(['--help'], io)` exits 0 and the help lists every group's first command; `run(['--version'], io)` prints the version. Prove the bin through a symlink as the SDK plan did.

- [ ] **Step 1b: bootstrap commands (spec §4.1)** in `src/commands/auth.ts` (lane A's file, merged by now): `register --email <e> --name <n> --password-stdin [--api-url]` → `POST /api/v1/auth/register` `{ email, name, password }`, prints `Created account <e>.` (JSON: the user view; a 403/422 from a closed instance is the API's own message). `login --email <e> --password-stdin [--token-name <n>] [--expires <30d|90d|365d|never>]` → `POST /api/v1/auth/login` capturing the `set-cookie` header, `POST /api/v1/auth/tokens` `{ name, expiresIn }` with `cookie:` set (name default `quillet-cli on <os.hostname()>`, expiry default `90d`), store `{ keyId: tokenId, secret, savedAt }` for the API URL, `POST /api/v1/auth/logout` with the cookie (failure ignored), print `Signed in to <url> as <name> (<e>) with personal token <tokenId>.`; a 404 on `/auth/tokens` → `CliError` with the sentence in spec §4.1, exit 1, nothing stored. The password comes from stdin only; `--password-stdin` is required with `--email`. The three requests are made with `ctx.io.fetch` directly (no credential yet), through the same `withRetry` and `errorFromResponse` as the client. Tests: register happy path and closed-instance refusal; login mints and stores the token and logs out; 404 on tokens stores nothing; the password never appears in stdout/stderr; `--json` purity.

- [ ] **Step 2: `assets upload --folder` name paths** — replace the id-only handling with `resolveFolder(ctx, value)` from `folders.ts`; test with a two-level path.

- [ ] **Step 3: README** — sections: install; `quillet login`; `.quilletrc` and the `sync` section (one file shared with the SDK); the command groups with one example each; sync workflow (init, diff, push, pull, the lock file, conflicts and `--force`); backup and the lossy restore sentence; `--json` and exit codes; CI usage with `QUILLET_MANAGEMENT_KEY`; the two CMS prerequisites (personal tokens for owner commands, the import route for full-fidelity restore).

- [ ] **Step 4: CI** — copy the SDK's two workflows (matrix Node 22 and 26; publish on `v*` with the tag-version check, lint, typecheck, test, build, `npm publish --provenance --access public`).

- [ ] **Step 5: integration suite** — `describe.skipIf(!enabled)` on `QUILLET_SMOKE_URL`, `QUILLET_SMOKE_PROJECT`, `QUILLET_SMOKE_MANAGEMENT_KEY`, `QUILLET_SMOKE_RESTORE_ENV`; all setup in `beforeAll`; drives `run()` with `realIo`-like io but captured stdout, in a temp cwd: `whoami`; `init --scope smoke/ --content-dir content --yes`; write two files, `push --json` (assert results), `publish` of both, `diff` clean (exit 0), edit one, `diff` shows `local-change`, `push`, `backup --dir`, `restore <dir> --env $RESTORE_ENV --dry-run`, then `restore … --yes`, then `diff --env $RESTORE_ENV` from a fresh `init` in another temp dir reads clean. The controller runs it against the local CMS with a `cli` key holding `content:read`, `content:write`, `content:publish`.

- [ ] **Step 6:** final checks, commits, hand back for the final review and the pull request.

---

## Amendment 2026-09-19 (applied to the running lanes by message)

Fresh-instance bootstrap (spec §4.1): Task 7 adds `register` and `login --email --password-stdin`, which mints a personal token through a password session; the CMS's personal-token routes are being built in parallel (`quillet-cms` branch `feat/personal-tokens`).

The CLI is the authoring surface an LLM will drive, so: keys follow the CMS grammar in full (segments `[a-z0-9][a-z0-9._-]*`, `_index` as a last segment, `_schemas/<name>`, `_singletons/<name>`) in every command and in the sync layout; lane B adds `schemas get|put|delete`, `content translations`, `content review` and `content work-queue`; lane C accepts the reserved shapes and dotted segments in `parsePath`/`pathFor`/`scanLocal`/`inScope`, pulls `_schemas/` by name and pushes them first. `src/config.ts`'s scope-prefix regex (`PREFIX`) refuses a leading underscore today — Task 7 widens it to accept `_schemas/` and `_singletons/` with a test.

## Self-review

**Spec coverage.** §2 package and `run(argv, io)`: Tasks 1, 2, 7. §3 config with the `sync` section: Task 2. §4 credentials and `login`: Tasks 2, 3. §5 client, output, exit codes, confirmation: Tasks 1, 2 (`Printer`, `Context.confirm`). §6 every row: Tasks 3 and 4 (tables), 5 (`init`…`status`), 6 (`backup`, `restore`). §7 sync: Task 5, with the hash rule pinned against the CMS. §8 backup format, export walk, lossy restore: Task 6. §9 repo, tests, integration, CI: Tasks 1 and 7. §10 the CMS follow-ups: named in the README (Task 7) and the personal-token hint in `Printer.error` (Task 3).

**Type consistency.** `CommandGroup.register(program, ctx)` and `run(argv, io, groups)` from Task 2 are what every lane's tests use. `must(await api.X(...))` is the one call shape. `errorFromEnvelope` is exported from `errors.ts` and used by `must`. `Lock`/`lockKey` from Task 5 are internal to that lane; Task 6 reads nothing from Task 5. `resolveFolder(ctx, idOrPath)` is fixed in Task 3 and consumed in Task 7. `Printer` method names (`list`, `show`, `done`, `raw`, `warn`, `progress`, `json`, `error`) are used by every lane as declared in Task 2.

**Known judgment calls.** Task 4's `types` command duplicates the SDK's generator by design (spec §1.1). The two pinned hash digests in Task 5 are computed from the CMS's own function at implementation time, not written here, so the plan cannot drift from the source of truth. Owner-only commands are implemented and tested against a fake that answers 403 with the API's sentence; they are exercised for real only once personal tokens exist.
