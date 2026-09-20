import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { SyncConfig } from '../../src/config.js'
import { run } from '../../src/main.js'
import { sync } from '../../src/commands/sync.js'
import { contentHash } from '../../src/sync/layout.js'
import { LOCK_FILE, lockKey, type Lock } from '../../src/sync/lock.js'
import { fakeApi, type Answer, type Route } from '../helpers/fake-api.js'
import { fakeIo, stderrOf, stdoutOf } from '../helpers/fake-io.js'

const BASE = '/api/v1/projects/acme/envs/main'
const KEY = 'qk_test:qs_test_secret'

/** A repository: a `.quilletrc`, a content directory and whatever files are handed in. */
function repo(
  over: { sync?: SyncConfig | null; files?: Record<string, string>; lock?: Lock } = {},
) {
  const root = mkdtempSync(join(tmpdir(), 'quillet-cmd-'))
  const config: Record<string, unknown> = {
    apiUrl: 'https://cms.test',
    project: 'acme',
    env: 'main',
  }
  if (over.sync !== null) {
    config.sync = over.sync ?? { contentDir: 'content', scope: [{ prefix: 'docs/' }] }
  }
  writeFileSync(join(root, '.quilletrc'), JSON.stringify(config, null, 2) + '\n')
  for (const [rel, text] of Object.entries(over.files ?? {})) {
    const path = join(root, rel)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, text)
  }
  if (over.lock) writeFileSync(join(root, LOCK_FILE), JSON.stringify(over.lock, null, 2) + '\n')
  return root
}

const io = (root: string, routes: Record<string, Route>, over: Record<string, unknown> = {}) =>
  fakeIo({
    cwd: root,
    env: { QUILLET_CONFIG: join(root, '.quilletrc'), QUILLET_MANAGEMENT_KEY: KEY },
    fetch: fakeApi(routes).fetch,
    ...over,
  })

const diffRoute = (results: unknown[]): Record<string, Route> => ({
  [`POST ${BASE}/sync/diff`]: (): Answer => [200, { results }],
})

const result = (key: string, status: string, over: Record<string, unknown> = {}) => ({
  key,
  locale: 'en-US',
  status,
  remoteVersion: null,
  remoteHash: null,
  ...over,
})

describe('diff', () => {
  it('groups the verdicts, warns about strays, and refuses with a conflict', async () => {
    const root = repo({
      files: {
        'content/docs/intro.en-US.md': '# Hi',
        'content/docs/clash.en-US.md': '# Local',
        'content/docs/stray.txt': 'x',
      },
      // `docs/old` was synced and then deleted locally; `docs/theirs` never was.
      lock: { [lockKey('docs/old', 'en-US')]: { version: 2, hash: contentHash('# Old') } },
    })
    const shell = io(
      root,
      diffRoute([
        result('docs/intro', 'local-change'),
        result('docs/clash', 'conflict', { remoteVersion: 7 }),
        result('docs/fresh', 'remote-change', { remoteVersion: 2 }),
        result('docs/old', 'missing-local'),
        result('docs/theirs', 'missing-local', { remoteVersion: 1 }),
        result('docs/new', 'new-local'),
        result('docs/same', 'unchanged'),
      ]),
    )
    expect(await run(['diff'], shell, [sync])).toBe(3)
    const out = stdoutOf(shell)
    expect(out).toContain('docs/clash (en-US)')
    // Conflicts come first, then local work, then what the server has moved on.
    expect(out.indexOf('docs/clash')).toBeLessThan(out.indexOf('docs/intro'))
    expect(out.indexOf('docs/intro')).toBeLessThan(out.indexOf('docs/new'))
    expect(out.indexOf('docs/new')).toBeLessThan(out.indexOf('docs/old'))
    expect(out.indexOf('docs/old')).toBeLessThan(out.indexOf('docs/fresh'))
    expect(out.indexOf('docs/fresh')).toBeLessThan(out.indexOf('docs/theirs'))
    expect(out).toContain('Deleted locally:')
    // A document the lock never knew is the server's, not a deletion of ours.
    expect(out).toContain('New on the server:')
    expect(out).not.toContain('docs/same')
    expect(out).toContain('3 changed locally, 2 on the server, 1 conflict, 1 unchanged.')
    expect(stderrOf(shell)).toContain('stray.txt')
  })

  it('answers 0 and the whole report under --json when nothing conflicts', async () => {
    const root = repo({ files: { 'content/docs/intro.en-US.md': '# Hi' } })
    const shell = io(root, diffRoute([result('docs/intro', 'unchanged')]))
    expect(await run(['diff', '--json'], shell, [sync])).toBe(0)
    const report = JSON.parse(stdoutOf(shell))
    expect(report.counts.unchanged).toBe(1)
    expect(report.entries[0].key).toBe('docs/intro')
    expect(report.ignored).toEqual([])
  })

  it('warns that a sidecar moved, which the body hash cannot see', async () => {
    const root = repo({
      files: {
        'content/docs/intro.en-US.md': '# Hi',
        'content/docs/intro.en-US.meta.json': '{"title":"New title"}',
      },
      lock: {
        [lockKey('docs/intro', 'en-US')]: {
          version: 3,
          hash: contentHash('# Hi'),
          meta: { title: 'Old title' },
        },
      },
    })
    const shell = io(root, diffRoute([result('docs/intro', 'unchanged', { remoteVersion: 3 })]))
    expect(await run(['diff'], shell, [sync])).toBe(0)
    const warning = stderrOf(shell)
    expect(warning).toContain('docs/intro (en-US): the sidecar changed')
    expect(warning).toContain('a field removed from it is cleared on the server')
    // And the push that follows really sends it.
    const pushed = io(root, {
      ...diffRoute([result('docs/intro', 'unchanged', { remoteVersion: 3 })]),
      [`POST ${BASE}/sync/bulk`]: ({ body }): Answer => {
        sent = body
        return [
          200,
          { results: [{ key: 'docs/intro', locale: 'en-US', status: 'updated', version: 4 }] },
        ]
      },
    })
    let sent: unknown
    expect(await run(['push'], pushed, [sync])).toBe(0)
    expect((sent as { documents: { title: string }[] }).documents[0].title).toBe('New title')
  })
})

describe('status', () => {
  it('prints the summary and nothing else', async () => {
    const root = repo({ files: { 'content/docs/intro.en-US.md': '# Hi' } })
    const shell = io(root, diffRoute([result('docs/intro', 'local-change')]))
    expect(await run(['status'], shell, [sync])).toBe(0)
    expect(stdoutOf(shell)).toBe('1 changed locally, 0 on the server, 0 conflicts, 0 unchanged.\n')
    const json = io(root, diffRoute([result('docs/intro', 'local-change')]))
    expect(await run(['status', '--json'], json, [sync])).toBe(0)
    expect(JSON.parse(stdoutOf(json))).toEqual({
      unchanged: 0,
      'local-change': 1,
      'remote-change': 0,
      conflict: 0,
      'new-local': 0,
      'missing-local': 0,
      'remote-new': 0,
    })
  })
})

describe('push', () => {
  const files = {
    'content/docs/intro.en-US.md': '# Hi',
    'content/docs/hero.en-US.json': '{"title":"T"}',
  }

  it('prints the plan under --dry-run and asks the API for nothing else', async () => {
    const root = repo({
      files,
      lock: { [lockKey('docs/old', 'en-US')]: { version: 2, hash: contentHash('# Old') } },
    })
    const calls: string[] = []
    const shell = io(root, {
      ...diffRoute([
        result('docs/intro', 'local-change'),
        result('docs/hero', 'new-local'),
        result('docs/old', 'missing-local'),
        result('docs/theirs', 'missing-local', { remoteVersion: 1 }),
        result('docs/clash', 'conflict'),
        result('docs/same', 'unchanged'),
      ]),
      [`POST ${BASE}/sync/bulk`]: (): Answer => {
        calls.push('bulk')
        return [200, { results: [] }]
      },
    })
    // A dry run prints the plan and stops, conflicts and all (spec §7.5).
    expect(await run(['push', '--dry-run', '--allow-delete'], shell, [sync])).toBe(0)
    const out = stdoutOf(shell)
    expect(out).toContain('+ create docs/hero (en-US)')
    expect(out).toContain('~ update docs/intro (en-US)')
    expect(out).toContain('- delete docs/old (en-US)')
    expect(out).toContain('! conflict docs/clash (en-US)')
    // Never a deletion: the lock has never seen it, so it is not ours to remove.
    expect(out).toContain('. skipped docs/theirs (en-US)')
    expect(out).not.toContain('- delete docs/theirs')
    expect(out).toContain('. skipped docs/same (en-US)')
    expect(calls).toEqual([])
    // A dry run writes nothing at all, the lock included.
    expect(JSON.parse(readFileSync(join(root, LOCK_FILE), 'utf8'))).toEqual({
      [lockKey('docs/old', 'en-US')]: { version: 2, hash: contentHash('# Old') },
    })
  })

  it('shows a conflict in the plan and refuses without --force', async () => {
    const root = repo({ files })
    const shell = io(root, {
      ...diffRoute([result('docs/clash', 'conflict', { remoteVersion: 7 })]),
      [`POST ${BASE}/sync/bulk`]: (): Answer => [200, { results: [] }],
    })
    expect(await run(['push'], shell, [sync])).toBe(3)
    expect(stderrOf(shell)).toContain('docs/clash (en-US): server is at v7')
  })

  it('pushes, writes the lock from the answer, and prints a line per result', async () => {
    const root = repo({ files })
    const shell = io(root, {
      ...diffRoute([result('docs/intro', 'local-change'), result('docs/hero', 'new-local')]),
      [`POST ${BASE}/sync/bulk`]: (): Answer => [
        200,
        {
          results: [
            { key: 'docs/hero', locale: 'en-US', status: 'created', version: 1 },
            { key: 'docs/intro', locale: 'en-US', status: 'updated', version: 4 },
          ],
        },
      ],
    })
    expect(await run(['push'], shell, [sync])).toBe(0)
    expect(stdoutOf(shell)).toContain('created docs/hero (en-US)')
    expect(stdoutOf(shell)).toContain('updated docs/intro (en-US)')
    expect(JSON.parse(readFileSync(join(root, LOCK_FILE), 'utf8'))).toEqual({
      [lockKey('docs/hero', 'en-US')]: { version: 1, hash: contentHash({ title: 'T' }) },
      [lockKey('docs/intro', 'en-US')]: { version: 4, hash: contentHash('# Hi') },
    })
  })

  it('publishes exactly what it created or updated under --publish', async () => {
    const root = repo({ files })
    let published: unknown
    const shell = io(root, {
      ...diffRoute([result('docs/intro', 'local-change'), result('docs/hero', 'new-local')]),
      [`POST ${BASE}/sync/bulk`]: (): Answer => [
        200,
        {
          results: [
            { key: 'docs/hero', locale: 'en-US', status: 'created', version: 1 },
            { key: 'docs/intro', locale: 'en-US', status: 'unchanged', version: 4 },
          ],
        },
      ],
      [`POST ${BASE}/publish`]: ({ body }): Answer => {
        published = body
        return [200, { results: [] }]
      },
    })
    expect(await run(['push', '--publish'], shell, [sync])).toBe(0)
    expect(published).toEqual({ documents: [{ key: 'docs/hero', locale: 'en-US' }] })
  })

  it('says a metadata edit is staying put when the document has also moved remotely', async () => {
    const root = repo({
      files: {
        'content/docs/intro.en-US.md': '# Hi',
        'content/docs/intro.en-US.meta.json': '{"title":"New title"}',
      },
      lock: {
        [lockKey('docs/intro', 'en-US')]: {
          version: 3,
          hash: contentHash('# Hi'),
          meta: { title: 'Old title' },
        },
      },
    })
    const answer = diffRoute([result('docs/intro', 'remote-change', { remoteVersion: 4 })])
    const shell = io(root, answer)
    expect(await run(['diff'], shell, [sync])).toBe(0)
    expect(stderrOf(shell)).toContain('pull and resolve it first')
    // And `push` says the same thing rather than going quiet about it.
    const pushed = io(root, {
      ...answer,
      [`POST ${BASE}/sync/bulk`]: (): Answer => [200, { results: [] }],
    })
    expect(await run(['push'], pushed, [sync])).toBe(0)
    expect(stderrOf(pushed)).toContain('the sidecar changed, but the document is remote-change')
  })

  it('says nothing about a sidecar the push is really carrying', async () => {
    const root = repo({
      files: {
        'content/docs/clash.en-US.md': '# Mine',
        'content/docs/clash.en-US.meta.json': '{"title":"New title"}',
        // The server dropped this one, so the diff calls it new-local although the
        // lock knows it — and `plan()` sends it like any other local document.
        'content/docs/back.en-US.md': '# Back',
        'content/docs/back.en-US.meta.json': '{"title":"Kept"}',
      },
      lock: {
        [lockKey('docs/clash', 'en-US')]: {
          version: 3,
          hash: contentHash('# Was'),
          meta: { title: 'Old title' },
        },
        [lockKey('docs/back', 'en-US')]: {
          version: 2,
          hash: contentHash('# Back'),
          meta: { title: 'Old' },
        },
      },
    })
    const answer = diffRoute([
      result('docs/clash', 'conflict', { remoteVersion: 7 }),
      result('docs/back', 'new-local'),
    ])
    const sentTitles: unknown[] = []
    const routes = {
      ...answer,
      [`POST ${BASE}/sync/bulk`]: ({ body }: { body: unknown }): Answer => {
        for (const d of (body as { documents: { title?: unknown }[] }).documents) {
          sentTitles.push(d.title)
        }
        return [200, { results: [] }]
      },
    }
    // Without --force the conflict stays behind and is named; the new-local one is
    // on its way, so nothing is said about it.
    const held = io(root, routes)
    // The conflict refuses the push (exit 3) — the warning is printed first.
    expect(await run(['push'], held, [sync])).toBe(3)
    expect(stderrOf(held)).toContain('docs/clash (en-US): the sidecar changed, but')
    expect(stderrOf(held)).not.toContain('docs/back')
    // With --force the conflict is an upsert too, so the warning is gone.
    const forced = io(root, routes)
    expect(await run(['push', '--force'], forced, [sync])).toBe(0)
    expect(stderrOf(forced)).not.toContain('the sidecar changed, but')
    expect(sentTitles).toContain('New title')
  })

  it('does not push a first sidecar on a document the lock has never seen', async () => {
    const root = repo({
      files: {
        'content/docs/intro.en-US.md': '# Hi',
        'content/docs/intro.en-US.meta.json': '{"title":"Mine"}',
      },
    })
    const calls: string[] = []
    const shell = io(root, {
      ...diffRoute([result('docs/intro', 'unchanged', { remoteVersion: 3 })]),
      [`POST ${BASE}/sync/bulk`]: (): Answer => {
        calls.push('bulk')
        return [200, { results: [] }]
      },
    })
    expect(await run(['push'], shell, [sync])).toBe(0)
    expect(calls).toEqual([])
    expect(stderrOf(shell)).not.toContain('sidecar')
  })

  it('keeps the lock of the batches that landed when a later one is refused', async () => {
    const entries = Array.from({ length: 501 }, (_, i) => `docs/d${String(i).padStart(3, '0')}`)
    const root = repo({
      files: Object.fromEntries(
        entries.map((key, i) => [`content/${key}.en-US.json`, `{"n":${i}}`]),
      ),
    })
    let call = 0
    const shell = io(root, {
      ...diffRoute(entries.map((key) => result(key, 'new-local'))),
      [`POST ${BASE}/sync/bulk`]: ({ body }): Answer => {
        call += 1
        const documents = (body as { documents: { key: string }[] }).documents
        if (call === 2) {
          return [
            409,
            {
              error: 'base_mismatch',
              message: 'Moved on.',
              conflicts: [
                { key: documents[0].key, locale: 'en-US', remoteVersion: 9, remoteHash: null },
              ],
            },
          ]
        }
        return [
          200,
          {
            results: documents.map((d, i) => ({
              key: d.key,
              locale: 'en-US',
              status: 'created',
              version: i + 1,
            })),
          },
        ]
      },
    })
    expect(await run(['push'], shell, [sync])).toBe(3)
    // Each batch is its own transaction: the 500 that went through are recorded.
    const lock = JSON.parse(readFileSync(join(root, LOCK_FILE), 'utf8'))
    expect(Object.keys(lock)).toHaveLength(500)
    expect(stderrOf(shell)).toContain('Batch 2 of 2 was refused')
  })

  it('exits 3 when the server has moved past the base the push named', async () => {
    const root = repo({ files })
    const shell = io(root, {
      ...diffRoute([result('docs/intro', 'local-change')]),
      [`POST ${BASE}/sync/bulk`]: (): Answer => [
        409,
        {
          error: 'base_mismatch',
          message: 'Moved on.',
          conflicts: [{ key: 'docs/intro', locale: 'en-US', remoteVersion: 9, remoteHash: null }],
        },
      ],
    })
    expect(await run(['push'], shell, [sync])).toBe(3)
    expect(stderrOf(shell)).toContain('docs/intro (en-US): server is at v9')
    // Nothing was applied, so nothing was written.
    expect(existsSync(join(root, LOCK_FILE))).toBe(false)
  })
})

/** A CMS with one project, one document and no components. */
const pullRoutes = (): Record<string, Route> => ({
  'GET /api/v1/projects/acme': (): Answer => [
    200,
    {
      id: 'p1',
      slug: 'acme',
      name: 'Acme',
      defaultLocale: 'en-US',
      locales: ['en-US'],
      settings: {},
      createdAt: '2026-01-31T12:00:00.000Z',
      role: null,
      limits: { assetMaxBytes: 1 },
    },
  ],
  [`GET ${BASE}/documents`]: (): Answer => [
    200,
    {
      items: [
        {
          key: 'docs/intro',
          locale: 'en-US',
          type: 'md',
          title: null,
          order: 0,
          tags: [],
          searchable: true,
          searchableSource: 'folder',
          schema: null,
          effectiveSchema: null,
          schemaSource: null,
          preview: null,
          version: 4,
          contentHash: contentHash('# Hello'),
          publishedVersion: null,
          createdBy: 'k',
          createdAt: '2026-01-31T12:00:00.000Z',
          updatedAt: '2026-01-31T12:00:00.000Z',
        },
      ],
      nextCursor: null,
    },
  ],
  [`GET ${BASE}/documents/*`]: ({ path }): Answer => {
    const key = decodeURIComponent(path.slice(`${BASE}/documents/`.length))
    if (key !== 'docs/intro') return [404, { error: 'not_found', message: 'no' }]
    return [
      200,
      {
        key,
        locale: 'en-US',
        type: 'md',
        title: null,
        order: 0,
        tags: [],
        searchable: true,
        searchableSource: 'folder',
        schema: null,
        effectiveSchema: null,
        schemaSource: null,
        preview: null,
        version: 4,
        contentHash: contentHash('# Hello'),
        publishedVersion: null,
        createdBy: 'k',
        createdAt: '2026-01-31T12:00:00.000Z',
        updatedAt: '2026-01-31T12:00:00.000Z',
        content: '# Hello',
      },
    ]
  },
})

describe('pull', () => {
  it('writes what the server holds, keeps local work, and writes the lock', async () => {
    const root = repo({
      files: {
        'content/docs/intro.en-US.md': '# Mine',
        'content/docs/intro.en-US.meta.json': '{ "title": "Mine" }',
        'content/docs/mine.en-US.md': '# New',
      },
      lock: {
        [lockKey('docs/intro', 'en-US')]: {
          version: 3,
          hash: contentHash('# Base'),
          meta: { title: 'Base' },
        },
      },
    })
    const shell = io(root, pullRoutes())
    expect(await run(['pull'], shell, [sync])).toBe(0)
    // Both sides moved, so the local file is left exactly as it was.
    expect(readFileSync(join(root, 'content', 'docs', 'intro.en-US.md'), 'utf8')).toBe('# Mine')
    expect(stdoutOf(shell)).toContain('kept docs/intro (en-US)')
    expect(stdoutOf(shell)).toContain('docs/mine (en-US)')
    // The sidecar was kept too, and the verdict line alone does not say so.
    expect(stderrOf(shell)).toContain('docs/intro (en-US): the sidecar changed')

    const forced = io(root, pullRoutes())
    expect(await run(['pull', '--force'], forced, [sync])).toBe(0)
    expect(readFileSync(join(root, 'content', 'docs', 'intro.en-US.md'), 'utf8')).toBe('# Hello')
    expect(stdoutOf(forced)).toContain('wrote content/docs/intro.en-US.md')
    expect(JSON.parse(readFileSync(join(root, LOCK_FILE), 'utf8'))).toEqual({
      [lockKey('docs/intro', 'en-US')]: { version: 4, hash: contentHash('# Hello') },
    })
  })
})

describe('init', () => {
  it('asks for what it needs on a terminal, writes the section, and pulls', async () => {
    const root = mkdtempSync(join(tmpdir(), 'quillet-init-'))
    const shell = fakeIo({
      cwd: root,
      env: { QUILLET_CONFIG: join(root, '.quilletrc'), QUILLET_MANAGEMENT_KEY: KEY },
      fetch: fakeApi(pullRoutes()).fetch,
      isTTY: true,
      answers: ['https://cms.test', 'acme', 'main', 'docs/'],
    })
    writeFileSync(join(root, '.quilletrc'), '{}\n')
    expect(await run(['init'], shell, [sync])).toBe(0)
    expect(JSON.parse(readFileSync(join(root, '.quilletrc'), 'utf8'))).toEqual({
      apiUrl: 'https://cms.test',
      project: 'acme',
      env: 'main',
      sync: { contentDir: 'content', scope: [{ prefix: 'docs/' }] },
    })
    expect(readFileSync(join(root, 'content', 'docs', 'intro.en-US.md'), 'utf8')).toBe('# Hello')
    expect(existsSync(join(root, LOCK_FILE))).toBe(true)
  })

  it('takes the folders and the locales from flags without asking anything', async () => {
    const root = mkdtempSync(join(tmpdir(), 'quillet-init-'))
    writeFileSync(
      join(root, '.quilletrc'),
      JSON.stringify({ apiUrl: 'https://cms.test', project: 'acme', env: 'main' }) + '\n',
    )
    const shell = io(root, pullRoutes())
    expect(
      await run(['init', '--content-dir', 'cms', '--scope', 'docs/', '--locales', 'en-US'], shell, [
        sync,
      ]),
    ).toBe(0)
    expect(JSON.parse(readFileSync(join(root, '.quilletrc'), 'utf8')).sync).toEqual({
      contentDir: 'cms',
      scope: [{ prefix: 'docs/', locales: ['en-US'] }],
    })
    expect(existsSync(join(root, 'cms', 'docs', 'intro.en-US.md'))).toBe(true)
  })

  it('run again with nothing to change, it keeps the section and pulls', async () => {
    const root = repo({})
    const shell = io(root, pullRoutes())
    expect(await run(['init'], shell, [sync])).toBe(0)
    expect(stderrOf(shell)).toContain('Using the sync section already in .quilletrc.')
    // The section is exactly as it was, and the lock the first run never wrote is there.
    expect(JSON.parse(readFileSync(join(root, '.quilletrc'), 'utf8')).sync).toEqual({
      contentDir: 'content',
      scope: [{ prefix: 'docs/' }],
    })
    expect(existsSync(join(root, LOCK_FILE))).toBe(true)
    expect(stdoutOf(shell)).toContain('wrote content/docs/intro.en-US.md')
  })

  it('takes flags that say what the section already says, slash or no slash', async () => {
    const root = repo({})
    const shell = io(root, pullRoutes())
    expect(await run(['init', '--scope', 'docs', '--content-dir', 'content'], shell, [sync])).toBe(
      0,
    )
    expect(existsSync(join(root, LOCK_FILE))).toBe(true)
    // Nothing was asked: a repository that is set up has nothing to ask about.
    expect(shell.prompts).toEqual([])
  })

  it('names the value that conflicts with the section it found', async () => {
    const dir = io(repo({}), pullRoutes())
    expect(await run(['init', '--content-dir', 'seed/content'], dir, [sync])).toBe(2)
    expect(stderrOf(dir)).toBe(
      'Already set up with contentDir "content"; you passed --content-dir seed/content. ' +
        'Edit sync in .quilletrc.\n',
    )
    const scope = io(repo({}), pullRoutes())
    expect(await run(['init', '--scope', 'blog/'], scope, [sync])).toBe(2)
    expect(stderrOf(scope)).toBe(
      'Already set up with scope "docs/"; you passed --scope blog/. Edit sync in .quilletrc.\n',
    )
    const locales = io(
      repo({ sync: { contentDir: 'content', scope: [{ prefix: 'docs/', locales: ['en-US'] }] } }),
      pullRoutes(),
    )
    expect(await run(['init', '--locales', 'de-DE'], locales, [sync])).toBe(2)
    expect(stderrOf(locales)).toBe(
      'Already set up with locales "en-US"; you passed --locales de-DE. Edit sync in .quilletrc.\n',
    )
  })

  it('refuses a content directory that holds files outside the scope, naming them', async () => {
    const root = mkdtempSync(join(tmpdir(), 'quillet-init-'))
    writeFileSync(
      join(root, '.quilletrc'),
      JSON.stringify({ apiUrl: 'https://cms.test', project: 'acme', env: 'main' }) + '\n',
    )
    mkdirSync(join(root, 'content', 'blog'), { recursive: true })
    writeFileSync(join(root, 'content', 'blog', 'post.en-US.md'), 'mine')
    const shell = io(root, pullRoutes())
    expect(await run(['init', '--scope', 'docs/'], shell, [sync])).toBe(2)
    expect(stderrOf(shell)).toContain('blog/post.en-US.md')
  })

  it('refuses a scope prefix the config loader would reject, before writing it', async () => {
    const root = mkdtempSync(join(tmpdir(), 'quillet-init-'))
    writeFileSync(
      join(root, '.quilletrc'),
      JSON.stringify({ apiUrl: 'https://cms.test', project: 'acme', env: 'main' }) + '\n',
    )
    const shell = io(root, pullRoutes())
    expect(await run(['init', '--scope', 'Docs Folder/'], shell, [sync])).toBe(2)
    expect(stderrOf(shell)).toContain('--scope Docs Folder/ is not a folder path')
    // Nothing was written: the config is exactly as it was.
    expect(JSON.parse(readFileSync(join(root, '.quilletrc'), 'utf8')).sync).toBeUndefined()
    expect(existsSync(join(root, 'content'))).toBe(false)
  })

  it('refuses without a terminal when it has nothing to go on', async () => {
    const root = mkdtempSync(join(tmpdir(), 'quillet-init-'))
    writeFileSync(join(root, '.quilletrc'), '{}\n')
    const shell = io(root, pullRoutes())
    expect(await run(['init', '--scope', 'docs/'], shell, [sync])).toBe(2)
    expect(stderrOf(shell)).toContain('--api-url')
  })
})

describe('every sync command', () => {
  it('needs the sync section before it will do anything', async () => {
    const root = repo({ sync: null })
    for (const argv of [['diff'], ['status'], ['push'], ['pull']]) {
      const shell = io(root, diffRoute([]))
      expect(await run(argv, shell, [sync])).toBe(2)
      expect(stderrOf(shell)).toContain('quillet init')
    }
  })
})
