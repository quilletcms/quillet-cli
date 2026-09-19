import { describe, expect, it } from 'vitest'
import { run } from '../../src/main.js'
import { publish } from '../../src/commands/publish.js'
import { fakeApi } from '../helpers/fake-api.js'
import { fakeIo, stderrOf, stdoutOf } from '../helpers/fake-io.js'

const env = {
  QUILLET_API_URL: 'https://cms.test',
  QUILLET_PROJECT: 'acme',
  QUILLET_ENV: 'main',
  QUILLET_MANAGEMENT_KEY: 'qk_1:qs_1',
}

const impact = (key: string, over = {}) => ({
  key,
  locale: 'en-US',
  version: 4,
  status: 'published',
  affects: [{ key: 'landing/home', locale: 'en-US' }],
  affectsLimit: 50,
  affectsDepth: 2,
  fallbackLocales: [],
  problems: {},
  blockers: [],
  ...over,
})

const result = (key: string, over = {}) => ({
  key,
  locale: 'en-US',
  version: 4,
  publishedAt: '2026-09-18T12:00:00.000Z',
  status: 'published',
  ...over,
})

describe('publish', () => {
  it('reads the impact of every key, then publishes and reports each result', async () => {
    const { fetch, calls } = fakeApi({
      'GET /api/v1/projects/acme/envs/main/publish-impact/*': ({ path }) => [
        200,
        impact(path.split('/publish-impact/')[1]),
      ],
      'POST /api/v1/projects/acme/envs/main/publish': () => [
        200,
        { results: [result('docs/intro'), result('docs/guides/start', { status: 'unchanged' })] },
      ],
    })
    const io = fakeIo({ env, fetch })
    expect(await run(['publish', 'docs/intro', 'docs/guides/start'], io, [publish])).toBe(0)
    expect(calls.map((c) => c.path)).toEqual([
      '/api/v1/projects/acme/envs/main/publish-impact/docs/intro',
      '/api/v1/projects/acme/envs/main/publish-impact/docs/guides/start',
      '/api/v1/projects/acme/envs/main/publish',
    ])
    expect(calls[2].body).toEqual({
      documents: [{ key: 'docs/intro' }, { key: 'docs/guides/start' }],
    })
    expect(stdoutOf(io)).toBe(
      'landing/home (en-US): inlines docs/intro\n' +
        'landing/home (en-US): inlines docs/guides/start\n' +
        'Published docs/intro (en-US) v4.\n' +
        'Unchanged docs/guides/start (en-US).\n',
    )
  })
  it('--impact stops after the list and posts nothing', async () => {
    const { fetch, calls } = fakeApi({
      'GET /api/v1/projects/acme/envs/main/publish-impact/*': () => [200, impact('docs/intro')],
    })
    const io = fakeIo({ env, fetch })
    expect(await run(['publish', 'docs/intro', '--impact'], io, [publish])).toBe(0)
    expect(calls).toHaveLength(1)
    expect(stdoutOf(io)).toBe('landing/home (en-US): inlines docs/intro\n')
    const j = fakeIo({ env, fetch })
    expect(await run(['publish', 'docs/intro', '--impact', '--json'], j, [publish])).toBe(0)
    expect(JSON.parse(stdoutOf(j)).impact[0].key).toBe('docs/intro')
    expect(stderrOf(j)).toBe('')
  })
  it('a blocker refuses the whole run with exit 1 and posts nothing', async () => {
    const { fetch, calls } = fakeApi({
      'GET /api/v1/projects/acme/envs/main/publish-impact/*': () => [
        200,
        impact('docs/intro', {
          blockers: [{ path: 'hero', message: 'hero is not published.', target: 'landing/hero' }],
        }),
      ],
    })
    const io = fakeIo({ env, fetch })
    expect(await run(['publish', 'docs/intro'], io, [publish])).toBe(1)
    expect(calls).toHaveLength(1)
    expect(stderrOf(io)).toBe('Cannot publish landing/hero: hero is not published.\n')
    expect(stdoutOf(io)).toBe('')
  })
  it('lets a page and the component it inlines go in one batch', async () => {
    const needsHero = {
      problems: { 'content.hero': 'Publish "components/hero-a" first.' },
      blockers: [
        {
          path: 'content.hero',
          message: 'Publish "components/hero-a" first.',
          target: 'components/hero-a',
        },
      ],
    }
    const { fetch, calls } = fakeApi({
      'GET /api/v1/projects/acme/envs/main/publish-impact/*': ({ path }) => {
        const key = path.split('/publish-impact/')[1]
        return [200, key === 'pages/home' ? impact(key, needsHero) : impact(key)]
      },
      'POST /api/v1/projects/acme/envs/main/publish': () => [
        200,
        { results: [result('pages/home'), result('components/hero-a')] },
      ],
    })
    const io = fakeIo({ env, fetch })
    // The CMS publishes a batch as one release, so a blocker naming a key in this
    // same batch is not a blocker.
    expect(await run(['publish', 'pages/home', 'components/hero-a'], io, [publish])).toBe(0)
    expect(calls.at(-1)?.path).toBe('/api/v1/projects/acme/envs/main/publish')
    expect(calls.at(-1)?.body).toEqual({
      documents: [{ key: 'pages/home' }, { key: 'components/hero-a' }],
    })

    // The same blocker with the target left out of the batch still refuses.
    const alone = fakeIo({ env, fetch })
    expect(await run(['publish', 'pages/home'], alone, [publish])).toBe(1)
    expect(stderrOf(alone)).toContain('Publish "components/hero-a" first.')
  })
  it('lets a schema and the documents bound to it go in one batch, and lets the publish decide', async () => {
    const schemaFirst = {
      problems: { schema: 'Publish the schema "page" first.' },
      blockers: [{ path: 'schema', message: 'Publish the schema "page" first.', target: null }],
    }
    const { fetch, calls } = fakeApi({
      'GET /api/v1/projects/acme/envs/main/publish-impact/*': ({ path }) => {
        const key = path.split('/publish-impact/')[1]
        return [200, key === 'pages/home' ? impact(key, schemaFirst) : impact(key)]
      },
      'POST /api/v1/projects/acme/envs/main/publish': () => [
        200,
        { results: [result('_schemas/page'), result('pages/home')] },
      ],
    })
    const io = fakeIo({ env, fetch })
    // The preflight cannot see the schema in this batch, and a changed schema
    // could never be named by a target at all: the publish itself is the authority.
    expect(await run(['publish', '_schemas/page', 'pages/home'], io, [publish])).toBe(0)
    expect(calls.at(-1)?.path).toBe('/api/v1/projects/acme/envs/main/publish')
    expect(calls.at(-1)?.body).toEqual({
      documents: [{ key: '_schemas/page' }, { key: 'pages/home' }],
    })
    expect(stderrOf(io)).toContain('Publish the schema "page" first.')

    // Alone, nothing in the batch can satisfy it: refused before the POST as before.
    const alone = fakeIo({ env, fetch })
    const before = calls.length
    expect(await run(['publish', 'pages/home'], alone, [publish])).toBe(1)
    expect(stderrOf(alone)).toContain('Publish the schema "page" first.')
    expect(calls.slice(before).map((c) => c.path)).toEqual([
      '/api/v1/projects/acme/envs/main/publish-impact/pages/home',
    ])
  })
  it('lets a batch through whose new schema drops a dependency the old one named', async () => {
    // The published `page` schema typed `hero` as a reference to components/hero,
    // which is unpublished; the schema in this batch makes it a plain object. The
    // per-key preflight measures the page against the old schema and names the
    // component, but the CMS validates the batch against the schema in it.
    const oldRule = {
      problems: { 'content.hero': 'Publish "components/hero" first.' },
      blockers: [
        {
          path: 'content.hero',
          message: 'Publish "components/hero" first.',
          target: 'components/hero',
        },
      ],
    }
    const { fetch, calls } = fakeApi({
      'GET /api/v1/projects/acme/envs/main/publish-impact/*': ({ path }) => {
        const key = path.split('/publish-impact/')[1]
        return [200, key === 'pages/home' ? impact(key, oldRule) : impact(key)]
      },
      'POST /api/v1/projects/acme/envs/main/publish': () => [
        200,
        { results: [result('_schemas/page'), result('pages/home')] },
      ],
    })
    const io = fakeIo({ env, fetch })
    expect(await run(['publish', '_schemas/page', 'pages/home'], io, [publish])).toBe(0)
    expect(calls.at(-1)?.path).toBe('/api/v1/projects/acme/envs/main/publish')
    expect(stderrOf(io)).toContain('Publish "components/hero" first.')

    // Alone, the same blocker still refuses before the POST.
    const alone = fakeIo({ env, fetch })
    const before = calls.length
    expect(await run(['publish', 'pages/home'], alone, [publish])).toBe(1)
    expect(calls.slice(before).some((c) => c.path.endsWith('/publish'))).toBe(false)
  })
  it('asks on a terminal and takes --yes, and prints one JSON document under --json', async () => {
    const { fetch } = fakeApi({
      'GET /api/v1/projects/acme/envs/main/publish-impact/*': () => [200, impact('docs/intro')],
      'POST /api/v1/projects/acme/envs/main/publish': () => [
        200,
        { results: [result('docs/intro')] },
      ],
    })
    const tty = fakeIo({ env, fetch, isTTY: true, confirms: [true] })
    expect(await run(['publish', 'docs/intro'], tty, [publish])).toBe(0)
    expect(tty.prompts).toEqual(['Publish 1 documents?'])
    const declined = fakeIo({ env, fetch, isTTY: true, confirms: [false] })
    expect(await run(['publish', 'docs/intro'], declined, [publish])).toBe(1)
    const j = fakeIo({ env, fetch })
    expect(await run(['publish', 'docs/intro', '--json'], j, [publish])).toBe(0)
    const answer = JSON.parse(stdoutOf(j)) as { impact: unknown[]; results: unknown[] }
    expect(answer.impact).toHaveLength(1)
    expect(answer.results).toHaveLength(1)
    expect(stderrOf(j)).toBe('')
  })
  it('sends the locale it was given and refuses a key the grammar does not allow', async () => {
    const { fetch, calls } = fakeApi({
      'GET /api/v1/projects/acme/envs/main/publish-impact/*': () => [200, impact('_index')],
      'POST /api/v1/projects/acme/envs/main/publish': () => [200, { results: [] }],
    })
    const io = fakeIo({ env, fetch })
    expect(await run(['publish', 'docs/_index', '--locale', 'de-DE'], io, [publish])).toBe(0)
    expect(calls[1].body).toEqual({ documents: [{ key: 'docs/_index', locale: 'de-DE' }] })
    const bad = fakeIo({ env, fetch })
    expect(await run(['publish', '_schemas'], bad, [publish])).toBe(2)
    expect(stderrOf(bad)).toContain('is not a document key')
  })
  it('a refused credential exits 4', async () => {
    const { fetch } = fakeApi({
      'GET /api/v1/projects/acme/envs/main/publish-impact/*': () => [
        401,
        { error: 'unauthorized', message: 'That key was refused.' },
      ],
    })
    const io = fakeIo({ env, fetch })
    expect(await run(['publish', 'docs/intro'], io, [publish])).toBe(4)
    expect(stderrOf(io)).toBe('That key was refused.\n')
  })
})

describe('unpublish', () => {
  it('confirms, posts and reports; a 409 exits 3', async () => {
    const { fetch, calls } = fakeApi({
      'POST /api/v1/projects/acme/envs/main/unpublish': () => [
        200,
        { results: [result('docs/intro', { status: 'unpublished', version: null })] },
      ],
    })
    const io = fakeIo({ env, fetch })
    expect(await run(['unpublish', 'docs/intro', '--yes'], io, [publish])).toBe(0)
    expect(calls[0].body).toEqual({ documents: [{ key: 'docs/intro' }] })
    expect(stdoutOf(io)).toBe('Unpublished docs/intro (en-US).\n')
    const headless = fakeIo({ env, fetch })
    expect(await run(['unpublish', 'docs/intro'], headless, [publish])).toBe(2)
    const conflict = fakeApi({
      'POST /api/v1/projects/acme/envs/main/unpublish': () => [
        409,
        { error: 'conflict', message: 'Something else moved it.' },
      ],
    })
    const c = fakeIo({ env, fetch: conflict.fetch })
    expect(await run(['unpublish', 'docs/intro', '--yes'], c, [publish])).toBe(3)
    expect(stderrOf(c)).toBe('Something else moved it.\n')
  })
  it('--json prints the results and nothing else', async () => {
    const { fetch } = fakeApi({
      'POST /api/v1/projects/acme/envs/main/unpublish': () => [
        200,
        { results: [result('docs/intro', { status: 'unpublished', version: null })] },
      ],
    })
    const io = fakeIo({ env, fetch })
    expect(await run(['unpublish', 'docs/intro', '--yes', '--json'], io, [publish])).toBe(0)
    expect(JSON.parse(stdoutOf(io))).toHaveLength(1)
    expect(stderrOf(io)).toBe('')
  })
})
