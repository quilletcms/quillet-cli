import { describe, expect, it } from 'vitest'
import { envs } from '../../src/commands/envs.js'
import { run } from '../../src/main.js'
import { fakeApi, type Route } from '../helpers/fake-api.js'
import { fakeIo, stderrOf, stdoutOf } from '../helpers/fake-io.js'

const env = {
  QUILLET_API_URL: 'https://cms.test',
  QUILLET_PROJECT: 'acme',
  QUILLET_MANAGEMENT_KEY: 'qk_1:qs_1',
}

const main = {
  id: 'e1',
  key: 'main',
  name: 'Main',
  isDefault: true,
  createdAt: '2026-01-31T12:00:00.000Z',
}
const staging = { ...main, id: 'e2', key: 'staging', name: 'Staging', isDefault: false }

describe('envs list', () => {
  it('renders KEY, NAME, DEFAULT and CREATED', async () => {
    const api = fakeApi({
      'GET /api/v1/projects/acme/environments': () => [200, [main, staging]],
    })
    const io = fakeIo({ env, fetch: api.fetch })
    expect(await run(['envs', 'list'], io, [envs])).toBe(0)
    expect(stdoutOf(io)).toBe(
      [
        'KEY      NAME     DEFAULT  CREATED',
        'main     Main     yes      2026-01-31T12:00:00.000Z',
        'staging  Staging           2026-01-31T12:00:00.000Z',
      ].join('\n') + '\n',
    )
    expect(api.calls.map((c) => [c.method, c.path])).toEqual([
      ['GET', '/api/v1/projects/acme/environments'],
    ])
  })
  it('answers --json with the array and nothing else', async () => {
    const io = fakeIo({
      env,
      fetch: fakeApi({ 'GET /api/v1/projects/acme/environments': () => [200, [main]] }).fetch,
    })
    expect(await run(['envs', 'list', '--json'], io, [envs])).toBe(0)
    expect(JSON.parse(stdoutOf(io))).toEqual([main])
    expect(stderrOf(io)).toBe('')
  })
  it('exits 4 when the credential is refused', async () => {
    const io = fakeIo({
      env,
      fetch: fakeApi({
        'GET /api/v1/projects/acme/environments': () => [
          401,
          { error: 'unauthorized', message: 'Invalid API key.' },
        ],
      }).fetch,
    })
    expect(await run(['envs', 'list'], io, [envs])).toBe(4)
    expect(stderrOf(io)).toBe('Invalid API key.\n')
  })
})

describe('envs show', () => {
  it('shows one environment and its counts', async () => {
    const detail = { ...main, documents: 12, keys: 2 }
    const api = fakeApi({ 'GET /api/v1/projects/acme/environments/main': () => [200, detail] })
    const io = fakeIo({ env, fetch: api.fetch })
    expect(await run(['envs', 'show', 'main'], io, [envs])).toBe(0)
    expect(stdoutOf(io)).toContain('documents:  12')
    expect(api.calls.map((c) => c.path)).toEqual(['/api/v1/projects/acme/environments/main'])
  })
})

describe('envs create', () => {
  it('names the environment after its key when --name is left out', async () => {
    const api = fakeApi({ 'POST /api/v1/projects/acme/environments': () => [201, staging] })
    const io = fakeIo({ env, fetch: api.fetch })
    expect(await run(['envs', 'create', 'staging'], io, [envs])).toBe(0)
    expect(api.calls[0]).toMatchObject({
      method: 'POST',
      path: '/api/v1/projects/acme/environments',
      body: { key: 'staging', name: 'staging' },
    })
    expect(stdoutOf(io)).toBe('Created environment staging.\n')
  })
  it('takes --name', async () => {
    const api = fakeApi({ 'POST /api/v1/projects/acme/environments': () => [201, staging] })
    const io = fakeIo({ env, fetch: api.fetch })
    expect(await run(['envs', 'create', 'staging', '--name', 'Staging'], io, [envs])).toBe(0)
    expect(api.calls[0].body).toEqual({ key: 'staging', name: 'Staging' })
  })
  it('shows the API-key sentence and the personal-token line, exit 4', async () => {
    const io = fakeIo({
      env,
      fetch: fakeApi({
        'POST /api/v1/projects/acme/environments': () => [
          403,
          {
            error: 'forbidden',
            message: 'This needs the owner role, which an API key never has.',
          },
        ],
      }).fetch,
    })
    expect(await run(['envs', 'create', 'staging'], io, [envs])).toBe(4)
    expect(stderrOf(io)).toBe(
      'This needs the owner role, which an API key never has.\nSign in with a personal token to do this.\n',
    )
    expect(stdoutOf(io)).toBe('')
  })
})

describe('envs delete', () => {
  const deletion = { deleted: { documents: 12, versions: 30, keys: 2 } }
  const routes: Record<string, Route> = {
    'DELETE /api/v1/projects/acme/environments/staging': () => [200, deletion],
  }
  it('asks first, then counts what went', async () => {
    const api = fakeApi(routes)
    const io = fakeIo({ env, isTTY: true, confirms: [true], fetch: api.fetch })
    expect(await run(['envs', 'delete', 'staging'], io, [envs])).toBe(0)
    expect(io.prompts).toEqual(['Delete environment staging and everything in it?'])
    expect(api.calls.map((c) => [c.method, c.path])).toEqual([
      ['DELETE', '/api/v1/projects/acme/environments/staging'],
    ])
    expect(stdoutOf(io)).toBe('Deleted environment staging: 12 documents, 30 versions, 2 keys.\n')
  })
  it('does nothing when the answer is no', async () => {
    const api = fakeApi(routes)
    const io = fakeIo({ env, isTTY: true, confirms: [false], fetch: api.fetch })
    expect(await run(['envs', 'delete', 'staging'], io, [envs])).toBe(1)
    expect(api.calls).toEqual([])
  })
  it('refuses without a terminal, exit 2', async () => {
    const api = fakeApi(routes)
    const io = fakeIo({ env, fetch: api.fetch })
    expect(await run(['envs', 'delete', 'staging'], io, [envs])).toBe(2)
    expect(api.calls).toEqual([])
    expect(stderrOf(io)).toContain('--yes')
  })
  it('answers --json with the response and nothing else', async () => {
    const api = fakeApi(routes)
    const io = fakeIo({ env, fetch: api.fetch })
    expect(await run(['envs', 'delete', 'staging', '--yes', '--json'], io, [envs])).toBe(0)
    expect(JSON.parse(stdoutOf(io))).toEqual(deletion)
    expect(stderrOf(io)).toBe('')
  })
})
