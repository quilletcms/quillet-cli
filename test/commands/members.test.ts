import { describe, expect, it } from 'vitest'
import { members } from '../../src/commands/members.js'
import { run } from '../../src/main.js'
import { fakeApi, type Route } from '../helpers/fake-api.js'
import { fakeIo, stderrOf, stdoutOf } from '../helpers/fake-io.js'

const env = {
  QUILLET_API_URL: 'https://cms.test',
  QUILLET_PROJECT: 'acme',
  QUILLET_MANAGEMENT_KEY: 'qk_1:qs_1',
}

const ann = { userId: 'u1', email: 'ann@example.test', name: 'Ann', role: 'owner' }
const bob = { userId: 'u2', email: 'bob@example.test', name: 'Bob', role: 'editor' }

describe('members list', () => {
  it('renders EMAIL, NAME, ROLE and USERID', async () => {
    const api = fakeApi({ 'GET /api/v1/projects/acme/members': () => [200, [ann, bob]] })
    const io = fakeIo({ env, fetch: api.fetch })
    expect(await run(['members', 'list'], io, [members])).toBe(0)
    expect(stdoutOf(io)).toBe(
      [
        'EMAIL             NAME  ROLE    USERID',
        'ann@example.test  Ann   owner   u1',
        'bob@example.test  Bob   editor  u2',
      ].join('\n') + '\n',
    )
    expect(api.calls.map((c) => [c.method, c.path])).toEqual([
      ['GET', '/api/v1/projects/acme/members'],
    ])
  })
  it('answers --json with the array and nothing else', async () => {
    const io = fakeIo({
      env,
      fetch: fakeApi({ 'GET /api/v1/projects/acme/members': () => [200, [ann]] }).fetch,
    })
    expect(await run(['members', 'list', '--json'], io, [members])).toBe(0)
    expect(JSON.parse(stdoutOf(io))).toEqual([ann])
    expect(stderrOf(io)).toBe('')
  })
  it('exits 4 when the credential is refused', async () => {
    const io = fakeIo({
      env,
      fetch: fakeApi({
        'GET /api/v1/projects/acme/members': () => [
          401,
          { error: 'unauthorized', message: 'Invalid API key.' },
        ],
      }).fetch,
    })
    expect(await run(['members', 'list'], io, [members])).toBe(4)
    expect(stderrOf(io)).toBe('Invalid API key.\n')
  })
})

describe('members add', () => {
  it('sends the email and the role', async () => {
    const api = fakeApi({ 'POST /api/v1/projects/acme/members': () => [201, bob] })
    const io = fakeIo({ env, fetch: api.fetch })
    const argv = ['members', 'add', 'bob@example.test', '--role', 'editor']
    expect(await run(argv, io, [members])).toBe(0)
    expect(api.calls[0]).toMatchObject({
      method: 'POST',
      path: '/api/v1/projects/acme/members',
      body: { email: 'bob@example.test', role: 'editor' },
    })
    expect(stdoutOf(io)).toBe('Added bob@example.test as editor.\n')
  })
  it('refuses an unknown role before asking the API, exit 2', async () => {
    const api = fakeApi({ 'POST /api/v1/projects/acme/members': () => [201, bob] })
    const io = fakeIo({ env, fetch: api.fetch })
    const argv = ['members', 'add', 'bob@example.test', '--role', 'admin']
    expect(await run(argv, io, [members])).toBe(2)
    expect(api.calls).toEqual([])
    expect(stderrOf(io)).toContain('admin')
  })
})

describe('members remove', () => {
  const routes: Record<string, Route> = {
    'GET /api/v1/projects/acme/members': () => [200, [ann, bob]],
    'DELETE /api/v1/projects/acme/members/u2': () => [204],
  }
  it('resolves an email through the listing, asks, then removes', async () => {
    const api = fakeApi(routes)
    const io = fakeIo({ env, isTTY: true, confirms: [true], fetch: api.fetch })
    expect(await run(['members', 'remove', 'bob@example.test'], io, [members])).toBe(0)
    expect(io.prompts).toEqual(['Remove bob@example.test from acme?'])
    expect(api.calls.map((c) => [c.method, c.path])).toEqual([
      ['GET', '/api/v1/projects/acme/members'],
      ['DELETE', '/api/v1/projects/acme/members/u2'],
    ])
    expect(stdoutOf(io)).toBe('Removed bob@example.test.\n')
  })
  it('takes a user id just as well', async () => {
    const api = fakeApi(routes)
    const io = fakeIo({ env, fetch: api.fetch })
    expect(await run(['members', 'remove', 'u2', '--yes'], io, [members])).toBe(0)
    expect(api.calls.map((c) => c.path)).toEqual([
      '/api/v1/projects/acme/members',
      '/api/v1/projects/acme/members/u2',
    ])
    expect(stdoutOf(io)).toBe('Removed bob@example.test.\n')
  })
  it('says so when nobody matches, exit 2', async () => {
    const api = fakeApi(routes)
    const io = fakeIo({ env, fetch: api.fetch })
    expect(await run(['members', 'remove', 'zoe@example.test', '--yes'], io, [members])).toBe(2)
    expect(api.calls.map((c) => c.method)).toEqual(['GET'])
    expect(stderrOf(io)).toContain('zoe@example.test')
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
    expect(await run(['members', 'remove', 'u2'], io, [members])).toBe(1)
    expect(stderrOf(io)).toBe('Cancelled.\n')
    expect(api.calls.map((c) => c.method)).toEqual(['GET'])
  })
  it('refuses without a terminal, exit 2', async () => {
    const api = fakeApi(routes)
    const io = fakeIo({ env, fetch: api.fetch })
    expect(await run(['members', 'remove', 'u2'], io, [members])).toBe(2)
    expect(api.calls.map((c) => c.method)).toEqual(['GET'])
    expect(stderrOf(io)).toContain('--yes')
  })
  it('answers --json with the user id and nothing else', async () => {
    const io = fakeIo({ env, fetch: fakeApi(routes).fetch })
    expect(await run(['members', 'remove', 'u2', '--yes', '--json'], io, [members])).toBe(0)
    expect(JSON.parse(stdoutOf(io))).toEqual({ userId: 'u2' })
    expect(stderrOf(io)).toBe('')
  })
})
