import { describe, expect, it } from 'vitest'
import { schemas } from '../../src/commands/schemas.js'
import { run } from '../../src/main.js'
import { fakeApi } from '../helpers/fake-api.js'
import { fakeIo, stderrOf, stdoutOf } from '../helpers/fake-io.js'

const env = {
  QUILLET_API_URL: 'https://cms.test',
  QUILLET_PROJECT: 'acme',
  QUILLET_ENV: 'main',
  QUILLET_MANAGEMENT_KEY: 'qk_1:qs_1',
}

const summary = (name: string, over = {}) => ({
  name,
  version: 3,
  publishedVersion: 2,
  documents: 12,
  title: 'Hero',
  fields: 4,
  embeds: [],
  singleton: false,
  page: false,
  ...over,
})

describe('schemas list', () => {
  it('prints the draft and published versions, the counts and the kind', async () => {
    const { fetch } = fakeApi({
      'GET /api/v1/projects/acme/envs/main/schemas': () => [
        200,
        { items: [summary('hero'), summary('settings', { singleton: true, title: null })] },
      ],
    })
    const io = fakeIo({ env, fetch })
    expect(await run(['schemas', 'list'], io, [schemas])).toBe(0)
    expect(stdoutOf(io)).toBe(
      'NAME      TITLE  DRAFT  PUBLISHED  DOCS  FIELDS  KIND\n' +
        'hero      Hero   3      2          12    4\n' +
        'settings         3      2          12    4       singleton\n',
    )
    const j = fakeIo({ env, fetch })
    expect(await run(['schemas', 'list', '--json'], j, [schemas])).toBe(0)
    expect(JSON.parse(stdoutOf(j))).toHaveLength(2)
    expect(stderrOf(j)).toBe('')
  })
  it('a refused credential exits 4', async () => {
    const { fetch } = fakeApi({
      'GET /api/v1/projects/acme/envs/main/schemas': () => [
        401,
        { error: 'unauthorized', message: 'That key was refused.' },
      ],
    })
    const io = fakeIo({ env, fetch })
    expect(await run(['schemas', 'list'], io, [schemas])).toBe(4)
    expect(stderrOf(io)).toBe('That key was refused.\n')
  })
})

describe('schemas validate', () => {
  const failing = {
    results: [
      { key: 'docs/intro', locale: 'en-US', valid: true, fields: {}, preview: null },
      {
        key: 'landing/hero',
        locale: 'de-DE',
        valid: false,
        fields: { title: 'This field is required.', 'blocks.0': 'Unknown block.' },
        preview: null,
      },
    ],
  }

  it('lists the failures, sends the mode, and exits 1', async () => {
    const modes: (string | null)[] = []
    const { fetch, calls } = fakeApi({
      'POST /api/v1/projects/acme/envs/main/schemas/hero/validate': ({ url }) => {
        modes.push(url.searchParams.get('mode'))
        return [200, failing]
      },
    })
    const io = fakeIo({ env, fetch })
    expect(await run(['schemas', 'validate', 'hero'], io, [schemas])).toBe(1)
    expect(calls[0].path).toBe('/api/v1/projects/acme/envs/main/schemas/hero/validate')
    expect(modes).toEqual(['current'])
    expect(stdoutOf(io)).toBe('landing/hero (de-DE): This field is required.\n')
    expect(stderrOf(io)).toBe('1 of 2 documents fail.\n')
    const published = fakeIo({ env, fetch })
    await run(['schemas', 'validate', 'hero', '--published'], published, [schemas])
    expect(modes).toEqual(['current', 'published'])
  })
  it('says so when every document passes', async () => {
    const { fetch } = fakeApi({
      'POST /api/v1/projects/acme/envs/main/schemas/hero/validate': () => [
        200,
        {
          results: [{ key: 'docs/intro', locale: 'en-US', valid: true, fields: {}, preview: null }],
        },
      ],
    })
    const io = fakeIo({ env, fetch })
    expect(await run(['schemas', 'validate', 'hero'], io, [schemas])).toBe(0)
    expect(stdoutOf(io)).toBe('0 of 1 documents fail.\n')
  })
  it('--json prints the response on stdout and still exits 1', async () => {
    const { fetch } = fakeApi({
      'POST /api/v1/projects/acme/envs/main/schemas/hero/validate': () => [200, failing],
    })
    const io = fakeIo({ env, fetch })
    expect(await run(['schemas', 'validate', 'hero', '--json'], io, [schemas])).toBe(1)
    expect(JSON.parse(stdoutOf(io)).results).toHaveLength(2)
    expect(JSON.parse(stderrOf(io)).message).toBe('1 of 2 documents fail.')
  })
})
