import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { content } from '../../src/commands/content.js'
import { run } from '../../src/main.js'
import { fakeApi, type Answer, type Route } from '../helpers/fake-api.js'
import { fakeIo, stderrOf, stdoutOf } from '../helpers/fake-io.js'

const env = {
  QUILLET_API_URL: 'https://cms.test',
  QUILLET_PROJECT: 'acme',
  QUILLET_ENV: 'main',
  QUILLET_MANAGEMENT_KEY: 'qk_1:qs_1',
}
const view = (key: string, over = {}) => ({
  key,
  locale: 'en-US',
  type: 'md',
  title: 'Intro',
  order: 0,
  tags: [],
  searchable: true,
  searchableSource: 'folder',
  schema: null,
  effectiveSchema: null,
  schemaSource: null,
  preview: null,
  version: 3,
  contentHash: 'h',
  publishedVersion: 2,
  createdBy: 'user:1',
  createdAt: '2026-09-17T12:00:00.000Z',
  updatedAt: '2026-09-18T12:00:00.000Z',
  ...over,
})

describe('content list', () => {
  it('pages with cursor, filters by prefix and type, prints columns', async () => {
    const pages = [
      { items: [view('docs/intro')], nextCursor: 'c1' },
      { items: [view('docs/guides/start', { type: 'json' })], nextCursor: null },
    ]
    const cursors: (string | null)[] = []
    let n = 0
    const { fetch, calls } = fakeApi({
      'GET /api/v1/projects/acme/envs/main/documents': ({ url }) => {
        expect(url.searchParams.get('prefix')).toBe('docs/')
        expect(url.searchParams.get('type')).toBe('md')
        cursors.push(url.searchParams.get('cursor'))
        return [200, pages[n++]]
      },
    })
    const io = fakeIo({ env, fetch })
    expect(await run(['content', 'list', 'docs/', '--type', 'md'], io, [content])).toBe(0)
    expect(calls).toHaveLength(2)
    expect(cursors).toEqual([null, 'c1'])
    expect(stdoutOf(io)).toBe(
      'KEY                LOCALE  TYPE  V  PUBLISHED  TITLE\n' +
        'docs/intro         en-US   md    3  2          Intro\n' +
        'docs/guides/start  en-US   json  3  2          Intro\n',
    )
  })
  it('--all-locales repeats the list per project locale', async () => {
    const { fetch, calls } = fakeApi({
      'GET /api/v1/projects/acme/envs/main/documents': ({ url }) => [
        200,
        {
          items: [view('docs/intro', { locale: url.searchParams.get('locale') })],
          nextCursor: null,
        },
      ],
      'GET /api/v1/projects/acme': () => [
        200,
        { slug: 'acme', defaultLocale: 'en-US', locales: ['en-US', 'de-DE'] },
      ],
    })
    const io = fakeIo({ env, fetch })
    expect(await run(['content', 'list', '--all-locales'], io, [content])).toBe(0)
    expect(calls.map((c) => c.path)).toEqual([
      '/api/v1/projects/acme',
      '/api/v1/projects/acme/envs/main/documents',
      '/api/v1/projects/acme/envs/main/documents',
    ])
    expect(stdoutOf(io)).toContain('de-DE')
  })
  it('--include-index asks for the folder settings the listing hides', async () => {
    const seen: (string | null)[] = []
    const { fetch } = fakeApi({
      'GET /api/v1/projects/acme/envs/main/documents': ({ url }): Answer => {
        seen.push(url.searchParams.get('includeIndex'))
        return [200, { items: [view('docs/_index', { type: 'json' })], nextCursor: null }]
      },
    })
    const io = fakeIo({ env, fetch })
    expect(await run(['content', 'list', '--include-index'], io, [content])).toBe(0)
    expect(stdoutOf(io)).toContain('docs/_index')
    const plain = fakeIo({ env, fetch })
    expect(await run(['content', 'list'], plain, [content])).toBe(0)
    // Asked for only when it is asked for: the flag is the whole difference.
    expect(seen).toEqual(['true', null])
  })
  it('--json prints the items and nothing else', async () => {
    const { fetch } = fakeApi({
      'GET /api/v1/projects/acme/envs/main/documents': () => [
        200,
        { items: [view('docs/intro')], nextCursor: null },
      ],
    })
    const io = fakeIo({ env, fetch })
    expect(await run(['content', 'list', '--json'], io, [content])).toBe(0)
    const parsed = JSON.parse(stdoutOf(io)) as { key: string }[]
    expect(parsed).toHaveLength(1)
    expect(parsed[0].key).toBe('docs/intro')
    expect(stderrOf(io)).toBe('')
  })
  it('a refused credential exits 4', async () => {
    const { fetch } = fakeApi({
      'GET /api/v1/projects/acme/envs/main/documents': () => [
        401,
        { error: 'unauthorized', message: 'That key was refused.' },
      ],
    })
    const io = fakeIo({ env, fetch })
    expect(await run(['content', 'list'], io, [content])).toBe(4)
    expect(stderrOf(io)).toBe('That key was refused.\n')
    expect(stdoutOf(io)).toBe('')
  })
})

describe('content get / put / delete', () => {
  it('get prints the body raw (json pretty, md as text) and --meta prints the view', async () => {
    const { fetch } = fakeApi({
      'GET /api/v1/projects/acme/envs/main/documents/*': ({ path }) => [
        200,
        path.endsWith('docs/intro')
          ? { ...view('docs/intro'), content: '# Hi' }
          : { ...view('landing/hero', { type: 'json' }), content: { title: 'T' } },
      ],
    })
    const md = fakeIo({ env, fetch })
    expect(await run(['content', 'get', 'docs/intro'], md, [content])).toBe(0)
    expect(stdoutOf(md)).toBe('# Hi')
    const js = fakeIo({ env, fetch })
    expect(await run(['content', 'get', 'landing/hero'], js, [content])).toBe(0)
    expect(stdoutOf(js)).toBe('{\n  "title": "T"\n}\n')
    const meta = fakeIo({ env, fetch })
    expect(await run(['content', 'get', 'docs/intro', '--meta', '--json'], meta, [content])).toBe(0)
    expect(JSON.parse(stdoutOf(meta)).key).toBe('docs/intro')
    expect(JSON.parse(stdoutOf(meta)).content).toBeUndefined()
  })
  it('sends the key unencoded and the locale as a query parameter', async () => {
    const { fetch, calls } = fakeApi({
      'GET /api/v1/projects/acme/envs/main/documents/*': () => [
        200,
        { ...view('docs/intro'), content: '# Hi' },
      ],
    })
    const io = fakeIo({ env, fetch })
    expect(await run(['content', 'get', 'docs/intro', '--locale', 'de-DE'], io, [content])).toBe(0)
    expect(calls[0].path).toBe('/api/v1/projects/acme/envs/main/documents/docs/intro')
  })
  it('put infers the type from the extension, sends metadata flags, and honours --if-match', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'quillet-put-'))
    writeFileSync(join(dir, 'hero.json'), '{"title":"T"}')
    writeFileSync(join(dir, 'intro.md'), '# Hi')
    const { fetch, calls } = fakeApi({
      'PUT /api/v1/projects/acme/envs/main/documents/*': ({ body }) => [
        200,
        view('x', { version: 4, ...(body as object) }),
      ],
    })
    const io = fakeIo({ env, fetch })
    expect(
      await run(
        [
          'content',
          'put',
          'landing/hero',
          '--file',
          join(dir, 'hero.json'),
          '--title',
          'Hero',
          '--tags',
          'a,b',
          '--schema',
          'hero',
          '--message',
          'm',
          '--locale',
          'de-DE',
          '--if-match',
          'abc',
        ],
        io,
        [content],
      ),
    ).toBe(0)
    expect(calls[0].path).toBe('/api/v1/projects/acme/envs/main/documents/landing/hero')
    expect(calls[0].body).toEqual({
      type: 'json',
      content: { title: 'T' },
      title: 'Hero',
      tags: ['a', 'b'],
      schema: 'hero',
      message: 'm',
    })
    expect(calls[0].headers.get('if-match')).toBe('W/"abc"')
    expect(stdoutOf(io)).toBe('Saved landing/hero (de-DE) v4.\n')
    const md = fakeIo({ env, fetch })
    await run(['content', 'put', 'docs/intro', '--file', join(dir, 'intro.md')], md, [content])
    expect(calls[1].body).toEqual({ type: 'md', content: '# Hi' })
  })
  it('delete confirms and prints referrers on 409 in_use', async () => {
    const { fetch } = fakeApi({
      'GET /api/v1/projects/acme/envs/main/documents/*': () => [200, view('docs/intro')],
      'DELETE /api/v1/projects/acme/envs/main/documents/*': () => [
        409,
        { error: 'in_use', message: 'This document is in use.' },
      ],
      'GET /api/v1/projects/acme/envs/main/references/*': () => [
        200,
        { usedBy: [{ key: 'landing/home', locale: 'en-US', path: 'hero' }] },
      ],
    })
    const io = fakeIo({ env, fetch })
    expect(await run(['content', 'delete', 'docs/intro', '--yes'], io, [content])).toBe(3)
    expect(stderrOf(io)).toBe('This document is in use.\n  landing/home (en-US) at hero\n')
    expect(await run(['content', 'delete', 'docs/intro'], fakeIo({ env, fetch }), [content])).toBe(
      2,
    )
  })
  it('delete says so when it worked', async () => {
    const { fetch, calls } = fakeApi({
      'DELETE /api/v1/projects/acme/envs/main/documents/*': () => [204],
    })
    const io = fakeIo({ env, fetch })
    expect(await run(['content', 'delete', 'docs/intro', '--yes'], io, [content])).toBe(0)
    expect(calls[0].path).toBe('/api/v1/projects/acme/envs/main/documents/docs/intro')
    expect(stdoutOf(io)).toBe('Deleted docs/intro.\n')
  })
})

describe('content versions / restore / refs', () => {
  const versions = {
    items: [
      {
        number: 3,
        contentHash: 'h3',
        message: null,
        createdBy: 'user:1',
        createdAt: '2026-09-18T12:00:00.000Z',
        publishedAt: null,
        content: '# v3',
      },
      {
        number: 2,
        contentHash: 'h2',
        message: 'two',
        createdBy: 'user:1',
        createdAt: '2026-09-17T12:00:00.000Z',
        publishedAt: '2026-09-17T13:00:00.000Z',
        content: '# v2',
      },
    ],
    nextCursor: null,
  }

  /** What a restore walks: the history with bodies, the document, the save, the publish. */
  const restoreRoutes = (): Record<string, Route> => ({
    'GET /api/v1/projects/acme/envs/main/versions/*': (): Answer => [200, versions],
    'GET /api/v1/projects/acme/envs/main/documents/*': (): Answer => [200, view('docs/intro')],
    'PUT /api/v1/projects/acme/envs/main/documents/*': ({ body }): Answer => [
      200,
      view('docs/intro', { version: 4, ...(body as object) }),
    ],
    'POST /api/v1/projects/acme/envs/main/publish': ({ body }): Answer => [
      200,
      {
        results: (body as { documents: { key: string }[] }).documents.map((document) => ({
          ...document,
          locale: 'en-US',
          status: 'published',
          version: 4,
          publishedAt: '2026-09-18T12:00:00.000Z',
        })),
      },
    ],
  })

  it('versions lists newest first; restore writes the chosen body as a draft', async () => {
    const { fetch, calls } = fakeApi(restoreRoutes())
    const io = fakeIo({ env, fetch })
    expect(await run(['content', 'versions', 'docs/intro'], io, [content])).toBe(0)
    expect(stdoutOf(io)).toBe(
      'V  CREATED               BY      PUBLISHED  MESSAGE\n' +
        '3  2026-09-18T12:00:00Z  user:1\n' +
        '2  2026-09-17T12:00:00Z  user:1  yes        two\n',
    )
    const r = fakeIo({ env, fetch })
    expect(await run(['content', 'restore', 'docs/intro', '2'], r, [content])).toBe(0)
    const put = calls.find((c) => c.method === 'PUT')!
    expect(put.body).toEqual({ type: 'md', content: '# v2', message: 'Restored v2' })
    expect(stdoutOf(r)).toBe(
      'Restored docs/intro (en-US) v2 as draft v4. ' +
        'Run `quillet publish docs/intro` to make it live.\n',
    )
    // A restore writes a draft and stops there: nothing went live.
    expect(calls.some((c) => c.path.endsWith('/publish'))).toBe(false)
  })
  it('restore --publish makes the draft it just wrote live, and says so', async () => {
    const { fetch, calls } = fakeApi(restoreRoutes())
    const io = fakeIo({ env, fetch })
    expect(await run(['content', 'restore', 'docs/intro', '2', '--publish'], io, [content])).toBe(0)
    const published = calls.find((c) => c.path.endsWith('/publish'))!
    expect(published.body).toEqual({ documents: [{ key: 'docs/intro' }] })
    // The publish comes after the save, not before it.
    expect(calls.findIndex((c) => c.method === 'PUT')).toBeLessThan(calls.indexOf(published))
    expect(stdoutOf(io)).toBe('Restored docs/intro (en-US) v2 as v4 and published it.\n')
  })
  it('restore --json is the written view, and says whether it published', async () => {
    const draft = fakeIo({ env, fetch: fakeApi(restoreRoutes()).fetch })
    expect(await run(['content', 'restore', 'docs/intro', '2', '--json'], draft, [content])).toBe(0)
    expect(JSON.parse(stdoutOf(draft))).toMatchObject({
      key: 'docs/intro',
      version: 4,
      content: '# v2',
      published: false,
    })
    expect(stderrOf(draft)).toBe('')
    const live = fakeIo({ env, fetch: fakeApi(restoreRoutes()).fetch })
    expect(
      await run(['content', 'restore', 'docs/intro', '2', '--publish', '--json'], live, [content]),
    ).toBe(0)
    expect(JSON.parse(stdoutOf(live)).published).toBe(true)
  })
  it('restore --publish sends the locale the run resolved', async () => {
    const { fetch, calls } = fakeApi(restoreRoutes())
    const io = fakeIo({ env, fetch })
    expect(
      await run(['content', 'restore', 'docs/intro', '2', '--publish', '--locale', 'de-DE'], io, [
        content,
      ]),
    ).toBe(0)
    expect(calls.find((c) => c.path.endsWith('/publish'))!.body).toEqual({
      documents: [{ key: 'docs/intro', locale: 'de-DE' }],
    })
  })
  it('restore refuses a version the history does not hold', async () => {
    const { fetch } = fakeApi({
      'GET /api/v1/projects/acme/envs/main/versions/*': () => [
        200,
        { items: [], nextCursor: null },
      ],
    })
    const io = fakeIo({ env, fetch })
    expect(await run(['content', 'restore', 'docs/intro', '9'], io, [content])).toBe(2)
    expect(stderrOf(io)).toContain('version 9')
  })
  it('refs prints what points at the key', async () => {
    const { fetch } = fakeApi({
      'GET /api/v1/projects/acme/envs/main/references/*': () => [
        200,
        { usedBy: [{ key: 'landing/home', locale: 'en-US', path: 'hero', preview: null }] },
      ],
    })
    const io = fakeIo({ env, fetch })
    expect(await run(['content', 'refs', 'docs/intro'], io, [content])).toBe(0)
    expect(stdoutOf(io)).toBe('KEY           LOCALE  PATH\nlanding/home  en-US   hero\n')
  })
})

describe('the key grammar', () => {
  const dir = mkdtempSync(join(tmpdir(), 'quillet-keys-'))
  writeFileSync(join(dir, 'settings.json'), '{"defaultSchema":"page"}')

  it('sends the root _index, which is the root folder\u2019s settings document', async () => {
    const { fetch, calls } = fakeApi({
      'GET /api/v1/projects/acme/envs/main/documents/*': ({ path }) => [
        200,
        { ...view(path.split('/documents/')[1], { type: 'json' }), content: { a: 1 } },
      ],
      'PUT /api/v1/projects/acme/envs/main/documents/*': ({ body }) => [
        200,
        view('_index', { version: 7, ...(body as object) }),
      ],
    })
    expect(await run(['content', 'get', '_index'], fakeIo({ env, fetch }), [content])).toBe(0)
    expect(
      await run(
        ['content', 'put', '_index', '--file', join(dir, 'settings.json')],
        fakeIo({ env, fetch }),
        [content],
      ),
    ).toBe(0)
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /api/v1/projects/acme/envs/main/documents/_index',
      'PUT /api/v1/projects/acme/envs/main/documents/_index',
    ])
  })

  it('accepts _index, _schemas, _singletons, _lakes and a dotted segment', async () => {
    const { fetch, calls } = fakeApi({
      'GET /api/v1/projects/acme/envs/main/documents/*': ({ path }) => [
        200,
        { ...view(path.split('/documents/')[1], { type: 'json' }), content: { a: 1 } },
      ],
      'PUT /api/v1/projects/acme/envs/main/documents/*': ({ body }) => [
        200,
        view('x', { version: 7, ...(body as object) }),
      ],
    })
    const io = fakeIo({ env, fetch })
    expect(
      await run(['content', 'put', 'docs/_index', '--file', join(dir, 'settings.json')], io, [
        content,
      ]),
    ).toBe(0)
    expect(await run(['content', 'get', '_schemas/hero'], fakeIo({ env, fetch }), [content])).toBe(
      0,
    )
    expect(
      await run(
        ['content', 'put', '_singletons/settings', '--file', join(dir, 'settings.json')],
        fakeIo({ env, fetch }),
        [content],
      ),
    ).toBe(0)
    expect(
      await run(['content', 'get', '_lakes/checkout-errors'], fakeIo({ env, fetch }), [content]),
    ).toBe(0)
    expect(
      await run(['content', 'get', 'docs/v1.2/intro'], fakeIo({ env, fetch }), [content]),
    ).toBe(0)
    expect(calls.map((c) => c.path)).toEqual([
      '/api/v1/projects/acme/envs/main/documents/docs/_index',
      '/api/v1/projects/acme/envs/main/documents/_schemas/hero',
      '/api/v1/projects/acme/envs/main/documents/_singletons/settings',
      '/api/v1/projects/acme/envs/main/documents/_lakes/checkout-errors',
      '/api/v1/projects/acme/envs/main/documents/docs/v1.2/intro',
    ])
  })
  it('refuses a bare reserved word and a shouted segment, without a request', async () => {
    const { fetch, calls } = fakeApi({})
    for (const key of [
      '_schemas',
      '_singletons',
      '_lakes',
      'Docs/Intro',
      'docs//intro',
      'docs/_index/a',
    ]) {
      const io = fakeIo({ env, fetch })
      expect(await run(['content', 'get', key], io, [content])).toBe(2)
      expect(stderrOf(io)).toContain('is not a document key')
    }
    expect(calls).toHaveLength(0)
  })
  it('--json prints the body of a document and nothing else', async () => {
    const { fetch } = fakeApi({
      'GET /api/v1/projects/acme/envs/main/documents/*': () => [
        200,
        { ...view('landing/hero', { type: 'json' }), content: { title: 'T' } },
      ],
    })
    const io = fakeIo({ env, fetch })
    expect(await run(['content', 'get', 'landing/hero', '--json'], io, [content])).toBe(0)
    expect(JSON.parse(stdoutOf(io))).toEqual({ title: 'T' })
    expect(stderrOf(io)).toBe('')
  })
})

describe('content translations / review / work-queue', () => {
  const translations = {
    key: 'docs/intro',
    defaultLocale: 'en-US',
    locales: [
      {
        locale: 'en-US',
        state: 'source',
        fallbacks: [],
        version: 5,
        publishedVersion: 5,
        review: null,
      },
      {
        locale: 'de-DE',
        state: 'partial',
        fallbacks: ['en-US'],
        version: 2,
        publishedVersion: null,
        review: {
          needed: true,
          reason: 'source-changed',
          reviewedSourceVersion: 3,
          reviewedVersion: 2,
          reviewedBy: 'user:1',
          reviewedAt: '2026-09-01T12:00:00.000Z',
          sourceVersion: 5,
        },
      },
    ],
  }

  it('translations prints one row per locale with its state and review', async () => {
    const { fetch, calls } = fakeApi({
      'GET /api/v1/projects/acme/envs/main/translations/*': () => [200, translations],
    })
    const io = fakeIo({ env, fetch })
    expect(await run(['content', 'translations', 'docs/intro'], io, [content])).toBe(0)
    expect(calls[0].path).toBe('/api/v1/projects/acme/envs/main/translations/docs/intro')
    expect(stdoutOf(io)).toBe(
      'LOCALE  STATUS   MISSING  REVIEW\n' +
        'en-US   source\n' +
        'de-DE   partial  en-US    source-changed\n',
    )
    const j = fakeIo({ env, fetch })
    expect(await run(['content', 'translations', 'docs/intro', '--json'], j, [content])).toBe(0)
    expect(JSON.parse(stdoutOf(j)).defaultLocale).toBe('en-US')
    expect(stderrOf(j)).toBe('')
  })
  it('review sends both version numbers and says what it marked', async () => {
    const { fetch, calls } = fakeApi({
      'GET /api/v1/projects/acme/envs/main/translations/*': () => [200, translations],
      'POST /api/v1/projects/acme/envs/main/translations/*': () => [200, translations],
    })
    const io = fakeIo({ env, fetch })
    expect(await run(['content', 'review', 'docs/intro', '--locale', 'de-DE'], io, [content])).toBe(
      0,
    )
    expect(calls[1].path).toBe('/api/v1/projects/acme/envs/main/translations/docs/intro/review')
    expect(calls[1].body).toEqual({ sourceVersion: 5, version: 2 })
    expect(stdoutOf(io)).toBe('Marked docs/intro (de-DE) as reviewed against source v5.\n')
    const none = fakeIo({ env, fetch })
    expect(await run(['content', 'review', 'docs/intro'], none, [content])).toBe(2)
    expect(stderrOf(none)).toContain('--locale')
  })
  it('review passes a 409 straight through as exit 3', async () => {
    const { fetch } = fakeApi({
      'GET /api/v1/projects/acme/envs/main/translations/*': () => [200, translations],
      'POST /api/v1/projects/acme/envs/main/translations/*': () => [
        409,
        { error: 'conflict', message: 'The source has moved on.' },
      ],
    })
    const io = fakeIo({ env, fetch })
    expect(await run(['content', 'review', 'docs/intro', '--locale', 'de-DE'], io, [content])).toBe(
      3,
    )
    expect(stderrOf(io)).toBe('The source has moved on.\n')
  })
  it('work-queue defaults to unpublished, pages, and stops at --limit', async () => {
    const item = (key: string) => ({
      key,
      locale: 'en-US',
      title: 'T',
      type: 'md',
      effectiveSchema: 'page',
      version: 4,
      publishedVersion: 3,
      updatedAt: '2026-09-18T12:00:00.000Z',
      state: 'source',
      fallbacks: [],
      review: null,
    })
    const pages = [
      { view: 'unpublished', items: [item('docs/a')], nextCursor: 'c1', scanned: 1 },
      { view: 'unpublished', items: [item('docs/b')], nextCursor: null, scanned: 1 },
    ]
    let n = 0
    const views: (string | null)[] = []
    const { fetch } = fakeApi({
      'GET /api/v1/projects/acme/envs/main/work-queue': ({ url }) => {
        views.push(url.searchParams.get('view'))
        return [200, pages[n++]]
      },
    })
    const io = fakeIo({ env, fetch })
    expect(await run(['content', 'work-queue'], io, [content])).toBe(0)
    expect(views).toEqual(['unpublished', 'unpublished'])
    expect(stdoutOf(io)).toBe(
      'KEY     LOCALE  TYPE  SCHEMA  V  PUBLISHED  UPDATED\n' +
        'docs/a  en-US   md    page    4  3          2026-09-18T12:00:00Z\n' +
        'docs/b  en-US   md    page    4  3          2026-09-18T12:00:00Z\n',
    )
    n = 0
    const one = fakeIo({ env, fetch })
    expect(
      await run(['content', 'work-queue', '--view', 'needs-review', '--limit', '1'], one, [
        content,
      ]),
    ).toBe(0)
    expect(stdoutOf(one).split('\n')).toHaveLength(3)
  })
})
