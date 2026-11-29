import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createApi } from '../../src/api/client.js'
import { CliError } from '../../src/api/errors.js'
import type { SyncScope } from '../../src/config.js'
import { contentHash, scanLocal, type DocType } from '../../src/sync/layout.js'
import { lockKey, type Lock } from '../../src/sync/lock.js'
import { pull } from '../../src/sync/pull.js'
import { fakeApi, type Answer } from '../helpers/fake-api.js'

const BASE = '/api/v1/projects/acme/envs/main'

interface Remote {
  key: string
  locale: string
  type: DocType
  content: unknown
  version: number
  title?: string | null
  order?: number
  tags?: string[]
  schema?: string | null
  searchable?: boolean
  searchableSource?: 'document' | 'folder'
  /** Only a test that is about the guard sets this. */
  hash?: string
}

const view = (d: Remote, withContent: boolean) => ({
  key: d.key,
  locale: d.locale,
  type: d.type,
  title: d.title ?? null,
  order: d.order ?? 0,
  tags: d.tags ?? [],
  searchable: d.searchable ?? true,
  searchableSource: d.searchableSource ?? 'folder',
  schema: d.schema ?? null,
  effectiveSchema: d.schema ?? null,
  schemaSource: d.schema ? 'document' : null,
  preview: null,
  version: d.version,
  contentHash: d.hash ?? contentHash(d.content),
  publishedVersion: null,
  createdBy: 'k',
  createdAt: '2026-01-31T12:00:00.000Z',
  updatedAt: '2026-01-31T12:00:00.000Z',
  ...(withContent ? { content: d.content } : {}),
})

/** A fake CMS: a listing that pages, a body per key, and a schema list. */
function server(docs: Remote[], schemas: string[] = []) {
  const fake = fakeApi({
    [`GET ${BASE}/documents`]: ({ url }): Answer => {
      const prefix = url.searchParams.get('prefix') ?? ''
      const locale = url.searchParams.get('locale')
      const cursor = Number(url.searchParams.get('cursor') ?? '0')
      const matching = docs.filter(
        (d) =>
          d.key.startsWith(prefix) &&
          d.locale === locale &&
          // The listing does not carry a folder's own `_index`: pull asks for those by key.
          !d.key.endsWith('_index'),
      )
      const page = matching.slice(cursor, cursor + 2)
      const next = cursor + 2 < matching.length ? String(cursor + 2) : null
      return [200, { items: page.map((d) => view(d, false)), nextCursor: next }]
    },
    [`GET ${BASE}/schemas`]: (): Answer => [
      200,
      {
        items: schemas.map((name) => ({
          name,
          version: 1,
          publishedVersion: null,
          documents: 0,
          title: null,
          fields: 1,
          embeds: [],
          singleton: false,
          page: false,
        })),
      },
    ],
    [`GET ${BASE}/documents/*`]: ({ path, url }): Answer => {
      const key = decodeURIComponent(path.slice(`${BASE}/documents/`.length))
      const locale = url.searchParams.get('locale')
      const found = docs.find((d) => d.key === key && d.locale === locale)
      return found
        ? [200, view(found, true)]
        : [404, { error: 'not_found', message: `No document ${key}` }]
    },
  })
  return {
    api: createApi({
      apiUrl: 'https://cms.test',
      credential: { keyId: 'qk_test', secret: 'qs_test_secret' },
      fetch: fake.fetch,
      version: '0.1.0',
    }),
    calls: fake.calls,
  }
}

function workingCopy(files: Record<string, string>) {
  const dir = join(mkdtempSync(join(tmpdir(), 'quillet-pull-')), 'content')
  for (const [rel, text] of Object.entries(files)) {
    const path = join(dir, rel)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, text)
  }
  return dir
}

const docsScope: SyncScope[] = [{ prefix: 'docs/' }]
const read = (dir: string, rel: string) => readFileSync(join(dir, rel), 'utf8')

describe('pull', () => {
  it('writes what the server holds, keeps local work, and records the API answer', async () => {
    const dir = workingCopy({
      'docs/intro.en-US.md': '# Hi',
      'docs/keep.en-US.md': '# Mine',
      'docs/clash.en-US.md': '# Local',
      'docs/gone.en-US.md': '# Left',
      'docs/brand-new.en-US.md': '# Never pushed',
    })
    const { api } = server([
      { key: 'docs/intro', locale: 'en-US', type: 'md', content: '# Hello', version: 4 },
      { key: 'docs/keep', locale: 'en-US', type: 'md', content: '# Old', version: 1 },
      { key: 'docs/clash', locale: 'en-US', type: 'md', content: '# Remote', version: 2 },
      {
        key: 'docs/fresh',
        locale: 'en-US',
        type: 'json',
        content: { a: 1 },
        version: 1,
        title: 'Fresh',
        order: 3,
        tags: ['x'],
        schema: 'hero',
        searchable: false,
        searchableSource: 'document',
      },
      { key: 'docs/guides/start', locale: 'en-US', type: 'md', content: '# Start', version: 1 },
      { key: 'docs/_index', locale: 'en-US', type: 'json', content: { title: 'Docs' }, version: 1 },
      {
        key: 'docs/guides/_index',
        locale: 'en-US',
        type: 'json',
        content: { title: 'Guides' },
        version: 1,
      },
    ])
    const lock: Lock = {
      [lockKey('docs/intro', 'en-US')]: { version: 3, hash: contentHash('# Hi') },
      [lockKey('docs/keep', 'en-US')]: { version: 1, hash: contentHash('# Old') },
      [lockKey('docs/clash', 'en-US')]: { version: 1, hash: contentHash('# Base') },
      [lockKey('docs/gone', 'en-US')]: { version: 5, hash: contentHash('# Left') },
    }
    const out = await pull(api, 'acme', 'main', dir, docsScope, ['en-US'], lock, { force: false })

    expect(out.written.map((path) => path.replace(dir + '/', '')).sort()).toEqual([
      'docs/_index.en-US.json',
      'docs/fresh.en-US.json',
      'docs/guides/_index.en-US.json',
      'docs/guides/start.en-US.md',
      'docs/intro.en-US.md',
    ])
    expect(read(dir, 'docs/intro.en-US.md')).toBe('# Hello')
    expect(read(dir, 'docs/fresh.en-US.json')).toBe('{\n  "a": 1\n}\n')
    expect(JSON.parse(read(dir, 'docs/fresh.en-US.meta.json'))).toEqual({
      title: 'Fresh',
      order: 3,
      tags: ['x'],
      schema: 'hero',
      searchable: false,
    })
    // A folder's `_index` never appears in the listing, so it is asked for by key.
    expect(JSON.parse(read(dir, 'docs/_index.en-US.json'))).toEqual({ title: 'Docs' })
    expect(JSON.parse(read(dir, 'docs/guides/_index.en-US.json'))).toEqual({ title: 'Guides' })
    // An inherited `searchable` is the folder's, not this document's: no sidecar for it.
    expect(existsSync(join(dir, 'docs', 'intro.en-US.meta.json'))).toBe(false)

    // Local work is left exactly as it was.
    expect(read(dir, 'docs/keep.en-US.md')).toBe('# Mine')
    expect(read(dir, 'docs/clash.en-US.md')).toBe('# Local')
    expect(read(dir, 'docs/gone.en-US.md')).toBe('# Left')
    expect(out.removed).toEqual([])
    expect(out.kept.map((entry) => [entry.key, entry.status]).sort()).toEqual([
      ['docs/brand-new', 'new-local'],
      ['docs/clash', 'conflict'],
      ['docs/gone', 'remote-change'],
      ['docs/keep', 'local-change'],
    ])

    // The lock records the server's version and the server's hash, never a local one.
    expect(out.lock[lockKey('docs/intro', 'en-US')]).toEqual({
      version: 4,
      hash: contentHash('# Hello'),
    })
    expect(out.lock[lockKey('docs/fresh', 'en-US')]).toEqual({
      version: 1,
      hash: contentHash({ a: 1 }),
      // What the sidecar says is recorded too: the body hash cannot see it.
      meta: { title: 'Fresh', order: 3, tags: ['x'], schema: 'hero', searchable: false },
    })
    // Nothing the pull left alone moved in the lock.
    expect(out.lock[lockKey('docs/keep', 'en-US')]).toEqual(lock[lockKey('docs/keep', 'en-US')])
    expect(out.lock[lockKey('docs/clash', 'en-US')]).toEqual(lock[lockKey('docs/clash', 'en-US')])
    expect(out.lock[lockKey('docs/gone', 'en-US')]).toEqual(lock[lockKey('docs/gone', 'en-US')])
  })

  it('asks for a key through the shared serializer, so its slashes stay slashes', async () => {
    const dir = workingCopy({})
    const { api, calls } = server([
      { key: 'docs/intro', locale: 'en-US', type: 'md', content: '# Hello', version: 4 },
    ])
    await pull(api, 'acme', 'main', dir, docsScope, ['en-US'], {}, { force: false })
    const asked = calls.filter((call) => call.path.startsWith(`${BASE}/documents/`))
    expect(asked.map((call) => call.path)).toContain(`${BASE}/documents/docs/intro`)
    expect(asked.some((call) => call.path.includes('%2F'))).toBe(false)
  })

  it('removes the file the old type wrote when the server changed the type', async () => {
    const dir = workingCopy({ 'docs/intro.en-US.md': '# Hi' })
    const { api } = server([
      { key: 'docs/intro', locale: 'en-US', type: 'json', content: { a: 1 }, version: 2 },
    ])
    const lock: Lock = {
      [lockKey('docs/intro', 'en-US')]: { version: 1, hash: contentHash('# Hi') },
    }
    const out = await pull(api, 'acme', 'main', dir, docsScope, ['en-US'], lock, { force: false })
    expect(out.written).toEqual([join(dir, 'docs', 'intro.en-US.json')])
    // Two files for one key+locale is what `scanLocal` refuses, so the old one goes.
    expect(existsSync(join(dir, 'docs', 'intro.en-US.md'))).toBe(false)
    expect(scanLocal(dir, docsScope).docs.map((d) => d.type)).toEqual(['json'])
  })

  it('keeps a folder _index whose folder has no other document in this locale', async () => {
    const dir = workingCopy({ 'docs/guides/_index.en-US.json': '{"title":"Guides"}' })
    const { api } = server([
      {
        key: 'docs/guides/_index',
        locale: 'en-US',
        type: 'json',
        content: { title: 'Guides' },
        version: 1,
      },
    ])
    const lock: Lock = {
      [lockKey('docs/guides/_index', 'en-US')]: {
        version: 1,
        hash: contentHash({ title: 'Guides' }),
      },
    }
    // The listing never carries an `_index`, and the folder has nothing else in it, so
    // only the working copy's own file says the folder is there at all.
    const out = await pull(api, 'acme', 'main', dir, docsScope, ['en-US'], lock, { force: true })
    expect(out.removed).toEqual([])
    expect(existsSync(join(dir, 'docs', 'guides', '_index.en-US.json'))).toBe(true)
    expect(out.lock[lockKey('docs/guides/_index', 'en-US')]).toEqual({
      version: 1,
      hash: contentHash({ title: 'Guides' }),
    })
  })

  it('reports a body the layout cannot hold and writes neither the file nor the lock', async () => {
    const dir = workingCopy({})
    const { api } = server([
      { key: 'docs/broken', locale: 'en-US', type: 'md', content: { not: 'a string' }, version: 1 },
      { key: 'docs/fine', locale: 'en-US', type: 'md', content: '# Fine', version: 1 },
    ])
    const out = await pull(api, 'acme', 'main', dir, docsScope, ['en-US'], {}, { force: false })
    expect(out.problems).toEqual([
      'docs/broken (en-US) is a md document, so its body must be a string, not object',
    ])
    expect(existsSync(join(dir, 'docs', 'broken.en-US.md'))).toBe(false)
    expect(out.lock[lockKey('docs/broken', 'en-US')]).toBeUndefined()
    // The rest of the pull still happens.
    expect(out.written).toEqual([join(dir, 'docs', 'fine.en-US.md')])
  })

  it('records the sidecar it wrote in the lock, so a later edit of it is visible', async () => {
    const dir = workingCopy({})
    const { api } = server([
      {
        key: 'docs/fresh',
        locale: 'en-US',
        type: 'json',
        content: { a: 1 },
        version: 1,
        title: 'Fresh',
        order: 3,
      },
    ])
    const out = await pull(api, 'acme', 'main', dir, docsScope, ['en-US'], {}, { force: false })
    expect(out.lock[lockKey('docs/fresh', 'en-US')]).toEqual({
      version: 1,
      hash: contentHash({ a: 1 }),
      meta: { title: 'Fresh', order: 3 },
    })
  })

  it('adopts content with no lock: a first pull writes the sidecar rather than conflicting', async () => {
    // A working copy someone checked out, or a lock written before `meta` was recorded:
    // there is nothing to have changed from, so the server's metadata is simply taken.
    const dir = workingCopy({ 'docs/fresh.en-US.json': '{\n  "a": 1\n}\n' })
    const { api } = server([
      {
        key: 'docs/fresh',
        locale: 'en-US',
        type: 'json',
        content: { a: 1 },
        version: 7,
        title: 'Fresh',
      },
    ])
    const out = await pull(api, 'acme', 'main', dir, docsScope, ['en-US'], {}, { force: false })
    expect(out.kept).toEqual([])
    expect(out.written).toEqual([join(dir, 'docs', 'fresh.en-US.json')])
    expect(JSON.parse(read(dir, 'docs/fresh.en-US.meta.json'))).toEqual({ title: 'Fresh' })
    expect(out.lock[lockKey('docs/fresh', 'en-US')]).toEqual({
      version: 7,
      hash: contentHash({ a: 1 }),
      meta: { title: 'Fresh' },
    })
  })

  it('keeps a document whose sidecar cannot be read, and replaces it under --force', async () => {
    const files = {
      'docs/fresh.en-US.json': '{\n  "a": 1\n}\n',
      'docs/fresh.en-US.meta.json': '{ not json',
    }
    const id = lockKey('docs/fresh', 'en-US')
    const lock: Lock = { [id]: { version: 1, hash: contentHash({ a: 1 }) } }
    const remote = () =>
      server([
        {
          key: 'docs/fresh',
          locale: 'en-US',
          type: 'json',
          content: { a: 1 },
          version: 1,
          title: 'Fresh',
        },
      ])

    // An unreadable sidecar is local work nobody can compare: kept, and said out loud.
    const dir = workingCopy(files)
    const out = await pull(remote().api, 'acme', 'main', dir, docsScope, ['en-US'], lock, {
      force: false,
    })
    expect(out.written).toEqual([])
    expect(out.kept.map((e) => [e.key, e.metaChanged])).toEqual([['docs/fresh', true]])
    expect(out.problems).toHaveLength(1)
    expect(out.problems[0]).toMatch(/is not valid JSON/)
    expect(read(dir, 'docs/fresh.en-US.meta.json')).toBe('{ not json')
    // The rest of the pull is unaffected: the whole run used to abort here.
    expect(out.lock[id]).toEqual(lock[id])

    // --force is the documented way out, so it must not be the one thing that cannot run.
    const forced = workingCopy(files)
    const again = await pull(remote().api, 'acme', 'main', forced, docsScope, ['en-US'], lock, {
      force: true,
    })
    expect(again.written).toHaveLength(1)
    expect(again.problems).toEqual([])
    expect(JSON.parse(read(forced, 'docs/fresh.en-US.meta.json'))).toEqual({ title: 'Fresh' })
  })

  it('keeps a sidecar edited locally when the body has not changed, and reports it', async () => {
    // Each case gets its own working copy: the third rewrites the sidecar, and a
    // shared directory would make one failure read as three.
    const edited = () =>
      workingCopy({
        'docs/fresh.en-US.json': '{\n  "a": 1\n}\n',
        'docs/fresh.en-US.meta.json': '{\n  "title": "edited locally"\n}\n',
      })
    const id = lockKey('docs/fresh', 'en-US')
    const lock: Lock = {
      [id]: { version: 1, hash: contentHash({ a: 1 }), meta: { title: 'Fresh' } },
    }
    const remote = (version: number, title: string) =>
      server([
        { key: 'docs/fresh', locale: 'en-US', type: 'json', content: { a: 1 }, version, title },
      ])

    // The server retitled it too: a conflict, and nothing on disk or in the lock moves.
    const one = edited()
    const out = await pull(
      remote(2, 'remote title').api,
      'acme',
      'main',
      one,
      docsScope,
      ['en-US'],
      lock,
      {
        force: false,
      },
    )
    expect(out.written).toEqual([])
    expect(out.kept.map((e) => [e.key, e.status, e.metaChanged])).toEqual([
      ['docs/fresh', 'conflict', true],
    ])
    expect(JSON.parse(read(one, 'docs/fresh.en-US.meta.json'))).toEqual({ title: 'edited locally' })
    expect(out.lock[id]).toEqual(lock[id])

    // The server as the lock remembers it: a plain local change, kept all the same.
    const two = edited()
    const again = await pull(
      remote(1, 'Fresh').api,
      'acme',
      'main',
      two,
      docsScope,
      ['en-US'],
      lock,
      {
        force: false,
      },
    )
    expect(again.kept.map((e) => [e.status, e.metaChanged])).toEqual([['local-change', true]])
    expect(JSON.parse(read(two, 'docs/fresh.en-US.meta.json'))).toEqual({ title: 'edited locally' })

    // --force takes the server's sidecar, as it takes the server's body.
    const three = edited()
    const forced = await pull(
      remote(2, 'remote title').api,
      'acme',
      'main',
      three,
      docsScope,
      ['en-US'],
      lock,
      {
        force: true,
      },
    )
    expect(forced.written).toHaveLength(1)
    expect(JSON.parse(read(three, 'docs/fresh.en-US.meta.json'))).toEqual({ title: 'remote title' })
    expect(forced.lock[id]).toEqual({
      version: 2,
      hash: contentHash({ a: 1 }),
      meta: { title: 'remote title' },
    })
  })

  it('reports a document whose path is a symbolic link, and leaves the link’s target alone', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'quillet-outside-'))
    const canary = join(outside, 'canary.md')
    writeFileSync(canary, 'ORIGINAL')
    const dir = workingCopy({ 'docs/other.en-US.md': '# Other' })
    symlinkSync(canary, join(dir, 'docs', 'intro.en-US.md'))
    const { api } = server([
      { key: 'docs/intro', locale: 'en-US', type: 'md', content: '# Remote', version: 1 },
    ])
    const out = await pull(api, 'acme', 'main', dir, docsScope, ['en-US'], {}, { force: false })
    expect(readFileSync(canary, 'utf8')).toBe('ORIGINAL')
    expect(out.written).toEqual([])
    expect(out.problems).toHaveLength(1)
    expect(out.problems[0]).toMatch(/symbolic link/)
    expect(out.lock[lockKey('docs/intro', 'en-US')]).toBeUndefined()
  })

  it('reports a document whose key or locale would climb out of the content dir, and writes nothing there', async () => {
    // Resolved: on macOS the temp dir sits under the `/var` link, which the symlink guard
    // would refuse by accident, hiding an escape that Linux would write.
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'quillet-pull-escape-'))
    const dir = join(root, 'content')
    mkdirSync(dir)
    const escaped = { key: 'docs/intro', locale: 'en-US/../../../pwned', type: 'json' as const }
    const fake = fakeApi({
      [`GET ${BASE}/documents`]: (): Answer => [
        200,
        { items: [view({ ...escaped, content: {}, version: 1 }, false)], nextCursor: null },
      ],
      [`GET ${BASE}/documents/*`]: ({ path }): Answer =>
        path.endsWith('/intro')
          ? [200, view({ ...escaped, content: { owned: true }, version: 1 }, true)]
          : [404, { error: 'not_found', message: 'none' }],
    })
    const api = createApi({
      apiUrl: 'https://cms.test',
      credential: { keyId: 'qk_test', secret: 'qs_test_secret' },
      fetch: fake.fetch,
      version: '0.1.0',
    })
    const out = await pull(
      api,
      'acme',
      'main',
      dir,
      [{ prefix: 'docs/' }],
      ['en-US'],
      {},
      {
        force: false,
      },
    )
    expect(out.written).toEqual([])
    expect(out.problems).toHaveLength(1)
    expect(existsSync(join(root, 'pwned.json'))).toBe(false)
    expect(existsSync(join(dirname(root), 'pwned.json'))).toBe(false)
    expect(out.lock).toEqual({})
  })

  it('under --force overwrites local work and removes what the server dropped', async () => {
    const dir = workingCopy({
      'docs/clash.en-US.md': '# Local',
      'docs/gone.en-US.md': '# Left',
      'docs/brand-new.en-US.md': '# Never pushed',
    })
    const { api } = server([
      { key: 'docs/clash', locale: 'en-US', type: 'md', content: '# Remote', version: 2 },
    ])
    const lock: Lock = {
      [lockKey('docs/clash', 'en-US')]: { version: 1, hash: contentHash('# Base') },
      [lockKey('docs/gone', 'en-US')]: { version: 5, hash: contentHash('# Left') },
    }
    const out = await pull(api, 'acme', 'main', dir, docsScope, ['en-US'], lock, { force: true })
    expect(read(dir, 'docs/clash.en-US.md')).toBe('# Remote')
    expect(out.removed).toEqual([join(dir, 'docs', 'gone.en-US.md')])
    expect(existsSync(join(dir, 'docs', 'gone.en-US.md'))).toBe(false)
    expect(out.lock[lockKey('docs/gone', 'en-US')]).toBeUndefined()
    // A file that was never pushed is local work, not a server deletion: --force keeps it.
    expect(existsSync(join(dir, 'docs', 'brand-new.en-US.md'))).toBe(true)
    expect(out.kept.map((entry) => entry.key)).toEqual(['docs/brand-new'])
  })

  it('pulls each locale a scope entry names, and no other', async () => {
    const dir = workingCopy({})
    const { api, calls } = server([
      { key: 'landing/hero', locale: 'en-US', type: 'json', content: { a: 1 }, version: 1 },
      { key: 'landing/hero', locale: 'de-DE', type: 'json', content: { a: 2 }, version: 1 },
      { key: 'landing/hero', locale: 'fr-FR', type: 'json', content: { a: 3 }, version: 1 },
    ])
    const scope: SyncScope[] = [{ prefix: 'landing/', locales: ['en-US', 'de-DE'] }]
    const out = await pull(
      api,
      'acme',
      'main',
      dir,
      scope,
      ['en-US', 'de-DE', 'fr-FR'],
      {},
      { force: false },
    )
    expect(out.written.map((path) => path.replace(dir + '/', '')).sort()).toEqual([
      'landing/hero.de-DE.json',
      'landing/hero.en-US.json',
    ])
    expect(existsSync(join(dir, 'landing', 'hero.fr-FR.json'))).toBe(false)
    expect(Object.keys(out.lock).sort()).toEqual([
      lockKey('landing/hero', 'de-DE'),
      lockKey('landing/hero', 'en-US'),
    ])
    // Two listings, one per locale the scope entry names, and never one for fr-FR.
    expect(calls.filter((c) => c.path === `${BASE}/documents`)).toHaveLength(2)
  })

  it('fetches every component the environment has when the scope names _schemas/', async () => {
    const dir = workingCopy({})
    const { api } = server(
      [
        {
          key: '_schemas/hero',
          locale: 'en-US',
          type: 'json',
          content: { type: 'object' },
          version: 2,
        },
      ],
      ['hero', 'absent'],
    )
    const out = await pull(
      api,
      'acme',
      'main',
      dir,
      [{ prefix: '_schemas/' }],
      ['en-US'],
      {},
      { force: false },
    )
    expect(out.written.map((path) => path.replace(dir + '/', ''))).toEqual([
      '_schemas/hero.en-US.json',
    ])
    expect(out.lock[lockKey('_schemas/hero', 'en-US')]).toEqual({
      version: 2,
      hash: contentHash({ type: 'object' }),
    })
  })

  it('writes a data lake as the json file it is, its title in the sidecar', async () => {
    // A lake's field order is the order the API delivers its fields in, so the file
    // must hold them in the order they came, not sorted.
    const content = {
      done: { $ref: 'common/done' },
      cardDeclined: { $ref: 'errors/card-declined' },
    }
    const dir = workingCopy({})
    const { api } = server([
      {
        key: '_lakes/checkout-errors',
        locale: 'en-US',
        type: 'json',
        content,
        version: 3,
        title: 'Checkout errors',
      },
    ])
    // A `_lakes/` scope also asks for `_lakes/_index` in each locale; the 404 for it is
    // no problem and writes nothing.
    const out = await pull(
      api,
      'acme',
      'main',
      dir,
      [{ prefix: '_lakes/' }],
      ['en-US', 'uk-UA'],
      {},
      { force: false },
    )
    expect(out.problems).toEqual([])
    expect(out.written.map((path) => path.replace(dir + '/', ''))).toEqual([
      '_lakes/checkout-errors.en-US.json',
    ])
    expect(read(dir, '_lakes/checkout-errors.en-US.json')).toBe(
      JSON.stringify(content, null, 2) + '\n',
    )
    expect(JSON.parse(read(dir, '_lakes/checkout-errors.en-US.meta.json'))).toEqual({
      title: 'Checkout errors',
    })
    expect(out.lock[lockKey('_lakes/checkout-errors', 'en-US')]).toEqual({
      version: 3,
      hash: contentHash(content),
      meta: { title: 'Checkout errors' },
    })
  })

  it('writes a lake whose property names are dotted paths exactly as they came', async () => {
    // A lake's property names are dotted paths the API expands on delivery; the file
    // keeps them flat, as one property each, never split into nested objects.
    const content = {
      'errors.card-declined': { $ref: 'errors/card-declined' },
      'general.buttons.add': { $ref: 'general/buttons/add' },
      done: { $ref: 'common/done' },
    }
    const dir = workingCopy({})
    const { api } = server([
      { key: '_lakes/site', locale: 'en-US', type: 'json', content, version: 4 },
    ])
    const out = await pull(
      api,
      'acme',
      'main',
      dir,
      [{ prefix: '_lakes/' }],
      ['en-US'],
      {},
      { force: false },
    )
    expect(out.problems).toEqual([])
    expect(read(dir, '_lakes/site.en-US.json')).toBe(JSON.stringify(content, null, 2) + '\n')
    const written = JSON.parse(read(dir, '_lakes/site.en-US.json'))
    expect(Object.keys(written)).toEqual(['errors.card-declined', 'general.buttons.add', 'done'])
    expect(written).not.toHaveProperty(['errors'])
    expect(out.lock[lockKey('_lakes/site', 'en-US')]).toEqual({
      version: 4,
      hash: contentHash(content),
    })
  })

  it('refuses a body whose hash is not the hash the server reported, naming the key', async () => {
    const dir = workingCopy({})
    const { api } = server([
      {
        key: 'docs/intro',
        locale: 'en-US',
        type: 'md',
        content: '# Hi',
        version: 1,
        hash: 'f'.repeat(64),
      },
    ])
    const failed = pull(api, 'acme', 'main', dir, docsScope, ['en-US'], {}, { force: false })
    await expect(failed).rejects.toThrow(CliError)
    await expect(failed).rejects.toThrow('docs/intro (en-US)')
  })
})
