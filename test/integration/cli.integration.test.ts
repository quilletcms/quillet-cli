import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { run } from '../../src/main.js'
import { fakeIo, stderrOf, stdoutOf } from '../helpers/fake-io.js'

/**
 * The CLI against a real CMS (spec §9).
 *
 * Everything here is driven through `run()` — the same entry `quillet` is — against
 * a live server, with the process's stdio captured and a throwaway home, so the
 * suite never reads or writes the developer's own credentials. It creates its own
 * scope, works inside it, and deletes what it made.
 *
 * It runs only when all four variables are set. `npm test` on a laptop with none of
 * them prints one line and passes.
 */
const URL_ = process.env.QUILLET_SMOKE_URL
const PROJECT = process.env.QUILLET_SMOKE_PROJECT
const KEY = process.env.QUILLET_SMOKE_MANAGEMENT_KEY
const RESTORE_ENV = process.env.QUILLET_SMOKE_RESTORE_ENV
const ENV = process.env.QUILLET_SMOKE_ENV ?? 'main'

const enabled = Boolean(URL_ && PROJECT && KEY && RESTORE_ENV)

/**
 * Whether the credential can create and delete environments.
 *
 * A personal token can; a `cli` key cannot, because the management API refuses every
 * owner-only route to a key by design. It matters here because the import route writes
 * into an **empty** environment and a soft-deleted document still counts as content: a
 * shared restore environment is good for exactly one run. With a token the suite makes
 * its own and throws it away, and can be run as often as you like.
 */
const PERSONAL_TOKEN = KEY?.startsWith('qt_') === true

/** What the full restore says when it is handed an environment somebody has used. */
const NOT_EMPTY =
  'restore environment is not empty; run with a personal token or point ' +
  'QUILLET_SMOKE_RESTORE_ENV at an empty one'

// The one line a run without the variables prints, and the only test it runs.
it.skipIf(enabled)('needs the four QUILLET_SMOKE_ variables to run', () => {
  console.log(
    'integration: skipped — set QUILLET_SMOKE_URL, QUILLET_SMOKE_PROJECT, QUILLET_SMOKE_MANAGEMENT_KEY and QUILLET_SMOKE_RESTORE_ENV to run this suite',
  )
  expect(enabled).toBe(false)
})

/** A repository with a `.quilletrc` and nothing else: what `quillet init` is handed. */
function checkout(env: string) {
  const root = mkdtempSync(join(tmpdir(), 'quillet-smoke-'))
  writeFileSync(
    join(root, '.quilletrc'),
    JSON.stringify({ apiUrl: URL_, project: PROJECT, env }, null, 2) + '\n',
  )
  return root
}

/** One command's world: this checkout, this credential, no terminal, a temp home. */
const shell = (cwd: string) =>
  fakeIo({
    cwd,
    env: {
      QUILLET_CONFIG: join(cwd, '.quilletrc'),
      QUILLET_MANAGEMENT_KEY: KEY,
      // Colour off, so the assertions compare the sentences as they are written.
      NO_COLOR: '1',
    },
    fetch: globalThis.fetch,
  })

describe.skipIf(!enabled)('the CLI against a real CMS', () => {
  /** A scope of this run's own, so two runs — or two branches — never collide. */
  let scope: string
  let mdKey: string
  let jsonKey: string
  let locale: string
  let root: string
  let archive: string
  /** Where the archive is restored: this run's own environment with a personal token. */
  let restoreEnv: string
  /** Whether `afterAll` has an environment of its own to delete rather than documents. */
  let ownsRestoreEnv = false
  /** Set when a shared restore environment turned out to hold content already. */
  let notEmpty = false

  /** Runs one command in `root` and answers its exit code and both streams. */
  const cli = async (argv: string[], cwd = root) => {
    const io = shell(cwd)
    const code = await run(argv, io)
    return { code, out: stdoutOf(io), err: stderrOf(io) }
  }

  beforeAll(async () => {
    const suffix = Math.random().toString(36).slice(2, 8)
    scope = `smoke-${suffix}/`
    mdKey = `${scope}intro`
    jsonKey = `${scope}hero`
    root = checkout(ENV)
    // A directory of this run's own, so two runs — or two branches — never read each
    // other's archive, and nothing has to be cleaned up between them.
    archive = join(mkdtempSync(join(tmpdir(), 'quillet-smoke-archive-')), 'backup')

    // An environment of this run's own where the credential allows it; otherwise the
    // one the variable names, which the full restore skips if it is not empty.
    restoreEnv = RESTORE_ENV as string
    if (PERSONAL_TOKEN) {
      restoreEnv = `restore-${suffix}`
      const made = await cli(['envs', 'create', restoreEnv, '--quiet'])
      expect(made.code, made.err).toBe(0)
      ownsRestoreEnv = true
    }

    // The project's default locale is what a document with no `--locale` is written
    // in, and what the on-disk file has to be named after.
    const shown = await cli(['projects', 'show', '--json'])
    expect(shown.code, shown.err).toBe(0)
    locale = (JSON.parse(shown.out) as { defaultLocale: string }).defaultLocale
  }, 60_000)

  afterAll(async () => {
    if (!enabled || !root) return
    // An environment this run made goes whole; a shared one keeps everything but the
    // two documents this run put in it.
    if (ownsRestoreEnv) {
      await cli(['envs', 'delete', restoreEnv, '--yes', '--quiet'])
    } else {
      for (const key of [mdKey, jsonKey]) {
        await cli(['content', 'delete', key, '--env', restoreEnv, '--yes', '--quiet'])
      }
    }
    for (const key of [mdKey, jsonKey]) {
      await cli(['content', 'delete', key, '--env', ENV, '--yes', '--quiet'])
    }
  }, 60_000)

  it('says who the credential is', async () => {
    const { code, out, err } = await cli(['whoami', '--json'])
    expect(code, err).toBe(0)
    const me = JSON.parse(out) as { kind: 'user' | 'key'; id?: string; keyId?: string }
    expect(['user', 'key']).toContain(me.kind)
    expect(me.kind === 'key' ? me.keyId : me.id).toMatch(/./)
  })

  it('sets the repository up and pulls an empty scope', async () => {
    const { code, err } = await cli(['init', '--scope', scope, '--yes'])
    expect(code, err).toBe(0)
    const config = JSON.parse(readFileSync(join(root, '.quilletrc'), 'utf8')) as {
      sync: { contentDir: string; scope: { prefix: string }[] }
    }
    expect(config.sync.scope).toEqual([{ prefix: scope }])
    expect(config.sync.contentDir).toBe('content')
  })

  it('pushes two documents, one of them with a sidecar', async () => {
    const dir = join(root, 'content', scope.slice(0, -1))
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, `intro.${locale}.md`), '# Intro\n\nThe first page.\n')
    writeFileSync(join(dir, `hero.${locale}.json`), JSON.stringify({ headline: 'Hello' }) + '\n')
    writeFileSync(
      join(dir, `hero.${locale}.meta.json`),
      JSON.stringify({ title: 'The hero', order: 1 }, null, 2) + '\n',
    )

    const { code, out, err } = await cli(['push', '--json'])
    expect(code, err).toBe(0)
    const answer = JSON.parse(out) as { results: { key: string; status: string }[] }
    expect(answer.results.map((r) => r.key).sort()).toEqual([jsonKey, mdKey])
    for (const result of answer.results) expect(result.status).toBe('created')
    // The lock is written from the server's answer, not from local computation.
    const lock = JSON.parse(readFileSync(join(root, 'quillet.lock'), 'utf8')) as Record<
      string,
      { version: number; hash: string }
    >
    expect(Object.keys(lock)).toHaveLength(2)
  })

  it('publishes both, and then reads clean', async () => {
    const published = await cli(['publish', mdKey, jsonKey, '--yes'])
    expect(published.code, published.err).toBe(0)
    const clean = await cli(['diff'])
    expect(clean.code, clean.err).toBe(0)
    expect(clean.out).not.toContain(`${mdKey} (`)
    // The summary is the last stdout line: `diff` prints nothing per unchanged document.
    expect(clean.out).toContain('2 unchanged.')
  })

  it('sees a local edit, and pushes it', async () => {
    const file = join(root, 'content', scope.slice(0, -1), `intro.${locale}.md`)
    writeFileSync(file, '# Intro\n\nThe first page, edited.\n')
    const changed = await cli(['diff'])
    expect(changed.code, changed.err).toBe(0)
    expect(changed.out).toContain('Changed locally:')
    expect(changed.out).toContain(mdKey)

    const pushed = await cli(['push', '--json'])
    expect(pushed.code, pushed.err).toBe(0)
    const answer = JSON.parse(pushed.out) as { results: { key: string; status: string }[] }
    expect(answer.results).toEqual([expect.objectContaining({ key: mdKey, status: 'updated' })])
    const again = await cli(['diff'])
    expect(again.code, again.err).toBe(0)
  })

  it('reports every locale of a document', async () => {
    const { code, out, err } = await cli(['content', 'translations', mdKey, '--json'])
    expect(code, err).toBe(0)
    const view = JSON.parse(out) as { locales: { locale: string }[] }
    expect(view.locales.map((row) => row.locale)).toContain(locale)
  })

  it('takes a backup into a directory', async () => {
    const { code, err } = await cli(['backup', '--dir', '--out', archive, '--json'])
    expect(code, err).toBe(0)
    const manifest = JSON.parse(readFileSync(join(archive, 'manifest.json'), 'utf8')) as {
      format: number
      skipped: { what: string }[]
    }
    expect(manifest.format).toBe(1)
    // Keys and members are the dashboard's, and the archive says so.
    expect(manifest.skipped.map((s) => s.what).sort()).toEqual(['keys', 'members'])
  })

  it('plans an --as-drafts restore into the other environment without doing it', async () => {
    const { code, out, err } = await cli([
      'restore',
      archive,
      '--as-drafts',
      '--env',
      restoreEnv,
      '--dry-run',
    ])
    expect(code, err).toBe(0)
    expect(out).toContain('Version history and timestamps are not restored by this command')
    expect(out).toContain('the asset URLs in Markdown bodies are rewritten')
  })

  it('restores whole into the other environment, history, hashes and asset ids intact', async (ctx) => {
    // A backup of this environment alone, in a directory of this run's own. An archive
    // of every environment carries the target as it is now — empty — and `--env` would
    // then restore that into itself.
    const one = join(mkdtempSync(join(tmpdir(), 'quillet-smoke-one-')), 'backup')
    const taken = await cli(['backup', '--dir', '--envs', ENV, '--out', one, '--quiet'])
    expect(taken.code, taken.err).toBe(0)

    const before = await cli(['assets', 'list', '--json'])
    expect(before.code, before.err).toBe(0)

    const restored = await cli(['restore', one, '--env', restoreEnv, '--yes', '--json'])
    // A restore environment somebody has already used is a refusal rather than a
    // failure: the route writes into an empty one, and only a token can make one here.
    if (restored.code === 3 && restored.err.includes('not_empty')) {
      notEmpty = true
      ctx.skip(NOT_EMPTY)
    }
    expect(restored.code, restored.err).toBe(0)
    const answer = JSON.parse(restored.out) as {
      committed: string[]
      counts: { documents: number; versions: number }
    }
    expect(answer.committed).toEqual([restoreEnv])
    expect(answer.counts.documents).toBeGreaterThanOrEqual(2)

    // Version numbers and content hashes are the same on both sides, which is the
    // whole difference between this and --as-drafts.
    const history = async (key: string, env: string) => {
      const { code, out, err } = await cli(['content', 'versions', key, '--env', env, '--json'])
      expect(code, err).toBe(0)
      return (JSON.parse(out) as Array<{ number: number; contentHash: string }>).map((version) => [
        version.number,
        version.contentHash,
      ])
    }
    for (const key of [mdKey, jsonKey]) {
      expect(await history(key, restoreEnv)).toEqual(await history(key, ENV))
    }

    // Asset ids are restored as they were: a restore into the project the archive came
    // from reuses every file rather than uploading a second copy under a new id.
    const after = await cli(['assets', 'list', '--json'])
    expect(after.code, after.err).toBe(0)
    const ids = (out: string) =>
      (JSON.parse(out) as Array<{ id: string }>).map((asset) => asset.id).sort()
    expect(ids(after.out)).toEqual(ids(before.out))
  }, 120_000)

  it('a fresh checkout of the other environment reads clean', async (ctx) => {
    ctx.skip(notEmpty, NOT_EMPTY)
    const other = checkout(restoreEnv)
    const started = await cli(['init', '--scope', scope, '--yes'], other)
    expect(started.code, started.err).toBe(0)
    const clean = await cli(['diff'], other)
    expect(clean.code, clean.err).toBe(0)
    expect(clean.out).toContain('0 changed locally, 0 on the server')
  })
})
