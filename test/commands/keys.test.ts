import { describe, expect, it } from 'vitest'
import { keys } from '../../src/commands/keys.js'
import { run } from '../../src/main.js'
import { fakeApi, type Route } from '../helpers/fake-api.js'
import { fakeIo, stderrOf, stdoutOf } from '../helpers/fake-io.js'

const env = {
  QUILLET_API_URL: 'https://cms.test',
  QUILLET_PROJECT: 'acme',
  QUILLET_MANAGEMENT_KEY: 'qk_1:qs_1',
}

const ci = {
  id: 'k1',
  keyId: 'qk_1',
  name: 'CI',
  kind: 'cli',
  scopes: ['content:read', 'content:write'],
  env: null,
  envDeleted: false,
  expiresAt: null,
  lastUsedAt: '2026-02-01T00:00:00.000Z',
  createdAt: '2026-01-31T12:00:00.000Z',
  revokedAt: null,
}
const site = {
  ...ci,
  id: 'k2',
  keyId: 'qk_2',
  name: 'Site',
  kind: 'delivery',
  scopes: ['content:read'],
  env: 'main',
  lastUsedAt: null,
}

describe('keys list', () => {
  it('renders the key, its scopes and what it is bound to', async () => {
    const api = fakeApi({ 'GET /api/v1/projects/acme/keys': () => [200, [ci, site]] })
    const io = fakeIo({ env, fetch: api.fetch })
    expect(await run(['keys', 'list'], io, [keys])).toBe(0)
    expect(stdoutOf(io)).toBe(
      [
        'KEYID  NAME  KIND      SCOPES                      ENV   LASTUSED',
        'qk_1   CI    cli       content:read,content:write  all   2026-02-01T00:00:00.000Z',
        'qk_2   Site  delivery  content:read                main',
      ].join('\n') + '\n',
    )
    expect(api.calls.map((c) => [c.method, c.path])).toEqual([
      ['GET', '/api/v1/projects/acme/keys'],
    ])
  })
  it('answers --json with the array and nothing else', async () => {
    const io = fakeIo({
      env,
      fetch: fakeApi({ 'GET /api/v1/projects/acme/keys': () => [200, [ci]] }).fetch,
    })
    expect(await run(['keys', 'list', '--json'], io, [keys])).toBe(0)
    expect(JSON.parse(stdoutOf(io))).toEqual([ci])
    expect(stderrOf(io)).toBe('')
  })
  it('exits 4 when the credential is refused', async () => {
    const io = fakeIo({
      env,
      fetch: fakeApi({
        'GET /api/v1/projects/acme/keys': () => [
          401,
          { error: 'unauthorized', message: 'Invalid API key.' },
        ],
      }).fetch,
    })
    expect(await run(['keys', 'list'], io, [keys])).toBe(4)
    expect(stderrOf(io)).toBe('Invalid API key.\n')
  })
})

const minted = { ...site, secret: 'qs_minted' }

describe('keys create', () => {
  const routes: Record<string, Route> = {
    'POST /api/v1/projects/acme/keys': () => [201, minted],
  }
  it('prints the secret alone on stdout and says what was made on stderr', async () => {
    const api = fakeApi(routes)
    const io = fakeIo({ env, fetch: api.fetch })
    const argv = [
      'keys',
      'create',
      'Site',
      '--kind',
      'delivery',
      '--scopes',
      'content:read',
      '--env',
      'main',
    ]
    expect(await run(argv, io, [keys])).toBe(0)
    expect(api.calls[0]).toMatchObject({
      method: 'POST',
      path: '/api/v1/projects/acme/keys',
      body: { name: 'Site', kind: 'delivery', scopes: ['content:read'], env: 'main' },
    })
    expect(stdoutOf(io)).toBe('qs_minted\n')
    expect(stderrOf(io)).toBe('Created delivery key qk_2 (Site). The secret is shown once.\n')
  })
  it('binds a key only when --env is given, never from the environment', async () => {
    const api = fakeApi(routes)
    const io = fakeIo({ env: { ...env, QUILLET_ENV: 'main' }, fetch: api.fetch })
    const argv = ['keys', 'create', 'CI', '--kind', 'cli', '--scopes', 'content:read,content:write']
    expect(await run(argv, io, [keys])).toBe(0)
    expect(api.calls[0].body).toEqual({
      name: 'CI',
      kind: 'cli',
      scopes: ['content:read', 'content:write'],
    })
  })
  it('sends --expires as expiresAt', async () => {
    const api = fakeApi(routes)
    const io = fakeIo({ env, fetch: api.fetch })
    const argv = [
      'keys',
      'create',
      'CI',
      '--kind',
      'cli',
      '--scopes',
      'content:read',
      '--expires',
      '2027-01-01T00:00:00.000Z',
    ]
    expect(await run(argv, io, [keys])).toBe(0)
    expect(api.calls[0].body).toMatchObject({ expiresAt: '2027-01-01T00:00:00.000Z' })
  })
  it('answers --json with the minted key, secret included, and nothing else', async () => {
    const io = fakeIo({ env, fetch: fakeApi(routes).fetch })
    const argv = [
      'keys',
      'create',
      'Site',
      '--kind',
      'delivery',
      '--scopes',
      'content:read',
      '--env',
      'main',
      '--json',
    ]
    expect(await run(argv, io, [keys])).toBe(0)
    expect(JSON.parse(stdoutOf(io))).toEqual({
      keyId: 'qk_2',
      secret: 'qs_minted',
      name: 'Site',
      kind: 'delivery',
      scopes: ['content:read'],
      env: 'main',
      expiresAt: null,
    })
    expect(stderrOf(io)).toBe('')
  })
  it('refuses an unknown scope before asking the API, exit 2', async () => {
    const api = fakeApi(routes)
    const io = fakeIo({ env, fetch: api.fetch })
    const argv = ['keys', 'create', 'CI', '--kind', 'cli', '--scopes', 'content:everything']
    expect(await run(argv, io, [keys])).toBe(2)
    expect(api.calls).toEqual([])
    expect(stderrOf(io)).toContain('content:everything')
  })
  it('shows the API field message for a delivery key with no environment, exit 1', async () => {
    const io = fakeIo({
      env,
      fetch: fakeApi({
        'POST /api/v1/projects/acme/keys': () => [
          422,
          {
            error: 'validation_failed',
            message: 'The request was refused.',
            fields: { env: 'A delivery key must be bound to an environment.' },
          },
        ],
      }).fetch,
    })
    const argv = ['keys', 'create', 'Site', '--kind', 'delivery', '--scopes', 'content:read']
    expect(await run(argv, io, [keys])).toBe(1)
    expect(stderrOf(io)).toBe(
      'The request was refused.\n  env: A delivery key must be bound to an environment.\n',
    )
    expect(stdoutOf(io)).toBe('')
  })
})

describe('keys revoke', () => {
  const routes: Record<string, Route> = {
    'DELETE /api/v1/projects/acme/keys/qk_2': () => [204],
  }
  it('asks first, then revokes by the public key id', async () => {
    const api = fakeApi(routes)
    const io = fakeIo({ env, isTTY: true, confirms: [true], fetch: api.fetch })
    expect(await run(['keys', 'revoke', 'qk_2'], io, [keys])).toBe(0)
    expect(io.prompts).toEqual(['Revoke key qk_2?'])
    expect(api.calls.map((c) => [c.method, c.path])).toEqual([
      ['DELETE', '/api/v1/projects/acme/keys/qk_2'],
    ])
    expect(stdoutOf(io)).toBe('Revoked key qk_2.\n')
  })
  it('does nothing when the answer is no', async () => {
    const api = fakeApi(routes)
    // NO_COLOR, so the refusal can be compared as the sentence it is.
    const io = fakeIo({
      env: { ...env, NO_COLOR: '1' },
      isTTY: true,
      confirms: [false],
      fetch: api.fetch,
    })
    expect(await run(['keys', 'revoke', 'qk_2'], io, [keys])).toBe(1)
    expect(stderrOf(io)).toBe('Cancelled.\n')
    expect(api.calls).toEqual([])
  })
  it('refuses without a terminal, exit 2', async () => {
    const api = fakeApi(routes)
    const io = fakeIo({ env, fetch: api.fetch })
    expect(await run(['keys', 'revoke', 'qk_2'], io, [keys])).toBe(2)
    expect(api.calls).toEqual([])
  })
  it('answers --json with the key id and nothing else', async () => {
    const io = fakeIo({ env, fetch: fakeApi(routes).fetch })
    expect(await run(['keys', 'revoke', 'qk_2', '--yes', '--json'], io, [keys])).toBe(0)
    expect(JSON.parse(stdoutOf(io))).toEqual({ keyId: 'qk_2' })
    expect(stderrOf(io)).toBe('')
  })
})
