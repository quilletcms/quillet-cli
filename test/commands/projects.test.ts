import { describe, expect, it } from 'vitest'
import { projects } from '../../src/commands/projects.js'
import { run } from '../../src/main.js'
import { fakeApi } from '../helpers/fake-api.js'
import { fakeIo, stderrOf, stdoutOf } from '../helpers/fake-io.js'

const env = {
  QUILLET_API_URL: 'https://cms.test',
  QUILLET_PROJECT: 'acme',
  QUILLET_MANAGEMENT_KEY: 'qk_1:qs_1',
}

const view = {
  id: 'p1',
  slug: 'acme',
  name: 'Acme',
  defaultLocale: 'en-US',
  locales: ['en-US', 'fr-FR'],
  settings: {},
  createdAt: '2026-01-31T12:00:00.000Z',
  role: 'owner',
  limits: { assetMaxBytes: 10 },
}
const other = { ...view, id: 'p2', slug: 'beta', name: 'Beta', locales: ['en-US'], role: null }

describe('projects list', () => {
  it('renders a column per field', async () => {
    const api = fakeApi({ 'GET /api/v1/projects': () => [200, [view, other]] })
    const io = fakeIo({ env, fetch: api.fetch })
    expect(await run(['projects', 'list'], io, [projects])).toBe(0)
    expect(stdoutOf(io)).toBe(
      [
        'SLUG  NAME  ROLE   LOCALES',
        'acme  Acme  owner  en-US,fr-FR',
        'beta  Beta         en-US',
      ].join('\n') + '\n',
    )
    expect(api.calls.map((c) => [c.method, c.path])).toEqual([['GET', '/api/v1/projects']])
  })
  it('answers --json with the array and nothing else', async () => {
    const io = fakeIo({
      env,
      fetch: fakeApi({ 'GET /api/v1/projects': () => [200, [view]] }).fetch,
    })
    expect(await run(['projects', 'list', '--json'], io, [projects])).toBe(0)
    expect(JSON.parse(stdoutOf(io))).toEqual([view])
    expect(stderrOf(io)).toBe('')
  })
  it('exits 4 when the credential is refused', async () => {
    const io = fakeIo({
      env,
      fetch: fakeApi({
        'GET /api/v1/projects': () => [401, { error: 'unauthorized', message: 'Invalid API key.' }],
      }).fetch,
    })
    expect(await run(['projects', 'list'], io, [projects])).toBe(4)
    expect(stderrOf(io)).toBe('Invalid API key.\n')
  })
})

describe('projects show', () => {
  it('falls back to the configured project', async () => {
    const api = fakeApi({ 'GET /api/v1/projects/acme': () => [200, view] })
    const io = fakeIo({ env, fetch: api.fetch })
    expect(await run(['projects', 'show'], io, [projects])).toBe(0)
    expect(api.calls.map((c) => c.path)).toEqual(['/api/v1/projects/acme'])
    expect(stdoutOf(io)).toContain('slug:           acme')
  })
  it('takes a slug over the configured project', async () => {
    const api = fakeApi({ 'GET /api/v1/projects/beta': () => [200, other] })
    const io = fakeIo({ env, fetch: api.fetch })
    expect(await run(['projects', 'show', 'beta', '--json'], io, [projects])).toBe(0)
    expect(JSON.parse(stdoutOf(io))).toEqual(other)
  })
})

describe('projects create', () => {
  it('sends the body the API asks for', async () => {
    const api = fakeApi({ 'POST /api/v1/projects': () => [201, view] })
    const io = fakeIo({ env, fetch: api.fetch })
    const argv = ['projects', 'create', 'acme', '--name', 'Acme', '--locales', 'en-US,fr-FR']
    expect(await run(argv, io, [projects])).toBe(0)
    expect(api.calls[0].body).toEqual({
      slug: 'acme',
      name: 'Acme',
      locales: ['en-US', 'fr-FR'],
      defaultLocale: 'en-US',
      environments: [{ key: 'main' }],
    })
    expect(stdoutOf(io)).toBe('Created project acme.\n')
  })
  it('takes --default-locale and --env', async () => {
    const api = fakeApi({ 'POST /api/v1/projects': () => [201, view] })
    const io = fakeIo({ env, fetch: api.fetch })
    const argv = [
      'projects',
      'create',
      'acme',
      '--name',
      'Acme',
      '--locales',
      'en-US, fr-FR',
      '--default-locale',
      'fr-FR',
      '--env',
      'prod',
    ]
    expect(await run(argv, io, [projects])).toBe(0)
    expect(api.calls[0].body).toMatchObject({
      defaultLocale: 'fr-FR',
      locales: ['en-US', 'fr-FR'],
      environments: [{ key: 'prod' }],
    })
  })
  it('shows the API-key sentence and the personal-token line, exit 4', async () => {
    const io = fakeIo({
      env,
      fetch: fakeApi({
        'POST /api/v1/projects': () => [
          403,
          {
            error: 'forbidden',
            message: 'This needs the owner role, which an API key never has.',
          },
        ],
      }).fetch,
    })
    const argv = ['projects', 'create', 'acme', '--name', 'Acme', '--locales', 'en-US']
    expect(await run(argv, io, [projects])).toBe(4)
    expect(stderrOf(io)).toBe(
      'This needs the owner role, which an API key never has.\nSign in with a personal token to do this.\n',
    )
    expect(stdoutOf(io)).toBe('')
  })
})
