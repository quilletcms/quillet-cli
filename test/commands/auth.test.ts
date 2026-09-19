import { describe, expect, it } from 'vitest'
import { auth } from '../../src/commands/auth.js'
import { readStore, writeStore } from '../../src/credentials.js'
import { run } from '../../src/main.js'
import { fakeApi } from '../helpers/fake-api.js'
import { fakeIo, stderrOf, stdoutOf } from '../helpers/fake-io.js'

const me = { id: 'u1', email: 'ann@example.test', name: 'Ann', kind: 'user', via: 'token' }

/** The other half of the union: a `cli` key, as `auth/me` answers for one. */
const key = {
  kind: 'key',
  keyId: 'qk_1',
  name: 'deploy',
  project: 'acme',
  env: 'main',
  scopes: ['content:read', 'content:write'],
}

const api = (who: unknown = me) =>
  fakeApi({
    'GET /api/v1/auth/me': ({ headers }) =>
      headers.get('authorization') === `Basic ${Buffer.from('qk_1:qs_1').toString('base64')}`
        ? [200, who]
        : [401, { error: 'unauthorized', message: 'Invalid API key.' }],
  })

describe('login', () => {
  it('prompts on a TTY, verifies, stores per api url, and prints who you are', async () => {
    const io = fakeIo({ isTTY: true, answers: ['qk_1', 'qs_1'], fetch: api().fetch })
    expect(await run(['login', '--api-url', 'https://cms.test/'], io, [auth])).toBe(0)
    expect(io.prompts).toEqual(['Key id', 'Secret'])
    expect(readStore(io)['https://cms.test']).toMatchObject({ keyId: 'qk_1', secret: 'qs_1' })
    expect(stdoutOf(io)).toBe('Signed in to https://cms.test as Ann (ann@example.test).\n')
    expect(stdoutOf(io)).not.toContain('qs_1')
  })
  it('says what a cli key may reach when the credential is one', async () => {
    const io = fakeIo({ isTTY: true, answers: ['qk_1', 'qs_1'], fetch: api(key).fetch })
    expect(await run(['login', '--api-url', 'https://cms.test'], io, [auth])).toBe(0)
    expect(stdoutOf(io)).toBe(
      'Signed in to https://cms.test as cli key qk_1 "deploy" on project acme, ' +
        'env main, scopes content:read, content:write.\n',
    )
  })
  it('takes --key-id and the secret from stdin off a TTY', async () => {
    const io = fakeIo({ stdin: 'qs_1\n', fetch: api().fetch })
    expect(
      await run(['login', '--api-url', 'https://cms.test', '--key-id', 'qk_1'], io, [auth]),
    ).toBe(0)
    expect(readStore(io)['https://cms.test'].secret).toBe('qs_1')
  })
  it('refuses a bad pair without storing it, exit 4', async () => {
    const io = fakeIo({ stdin: 'wrong\n', fetch: api().fetch })
    expect(
      await run(['login', '--api-url', 'https://cms.test', '--key-id', 'qk_1'], io, [auth]),
    ).toBe(4)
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
    writeStore(io, {
      'https://cms.test': { keyId: 'qk_1', secret: 'qs_1', savedAt: 'x' },
      'https://b.test': { keyId: 'a', secret: 'b', savedAt: 'x' },
    })
    expect(await run(['whoami'], io, [auth])).toBe(0)
    expect(stdoutOf(io)).toBe('Ann (ann@example.test) at https://cms.test (via token)\n')
    const j = fakeIo({
      env: { QUILLET_API_URL: 'https://cms.test' },
      home: io.home,
      fetch: api().fetch,
    })
    expect(await run(['whoami', '--json'], j, [auth])).toBe(0)
    expect(JSON.parse(stdoutOf(j))).toEqual(me)
    const l = fakeIo({ env: { QUILLET_API_URL: 'https://cms.test' }, home: io.home })
    expect(await run(['logout'], l, [auth])).toBe(0)
    expect(Object.keys(readStore(l))).toEqual(['https://b.test'])
    expect(stdoutOf(l)).toBe('Signed out of https://cms.test.\n')
  })

  it('whoami describes a cli key by what it may reach, and --json is the view', async () => {
    const io = fakeIo({
      env: { QUILLET_API_URL: 'https://cms.test', QUILLET_MANAGEMENT_KEY: 'qk_1:qs_1' },
      fetch: api(key).fetch,
    })
    expect(await run(['whoami'], io, [auth])).toBe(0)
    expect(stdoutOf(io)).toBe(
      'cli key qk_1 "deploy" on project acme, env main, ' +
        'scopes content:read, content:write at https://cms.test\n',
    )
    const j = fakeIo({
      env: { QUILLET_API_URL: 'https://cms.test', QUILLET_MANAGEMENT_KEY: 'qk_1:qs_1' },
      fetch: api(key).fetch,
    })
    expect(await run(['whoami', '--json'], j, [auth])).toBe(0)
    expect(JSON.parse(stdoutOf(j))).toEqual(key)
  })

  it('an unbound key reads as every environment', async () => {
    const io = fakeIo({
      env: { QUILLET_API_URL: 'https://cms.test', QUILLET_MANAGEMENT_KEY: 'qk_1:qs_1' },
      fetch: api({ ...key, env: null, scopes: [] }).fetch,
    })
    expect(await run(['whoami'], io, [auth])).toBe(0)
    expect(stdoutOf(io)).toContain('env all, scopes none at https://cms.test')
  })
})
