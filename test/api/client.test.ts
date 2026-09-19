import { describe, expect, it } from 'vitest'
import { createApi, keyPath, must, withRetry } from '../../src/api/client.js'
import { ApiError, NetworkError } from '../../src/api/errors.js'
import { fakeApi } from '../helpers/fake-api.js'

const opts = (fetch: typeof globalThis.fetch) => ({
  apiUrl: 'https://cms.test',
  credential: { keyId: 'qk_1', secret: 'qs_1' },
  fetch,
  version: '0.1.0',
  sleep: async () => {},
})

describe('createApi', () => {
  it('sends basic auth and a user agent, and must() unwraps data', async () => {
    const { fetch, calls } = fakeApi({
      'GET /api/v1/auth/me': () => [
        200,
        { id: 'u1', email: 'a@b.c', name: 'A', kind: 'user', via: 'token' },
      ],
    })
    const api = createApi(opts(fetch))
    const me = must(await api.GET('/api/v1/auth/me'))
    expect(me.kind === 'user' && me.email).toBe('a@b.c')
    expect(calls[0].headers.get('authorization')).toBe(
      `Basic ${Buffer.from('qk_1:qs_1').toString('base64')}`,
    )
    expect(calls[0].headers.get('user-agent')).toBe('quillet-cli/0.1.0')
  })

  it('must() reads a refusal handed back as text, when the text is the envelope', () => {
    // A `parseAs: 'text'` route (`quillet types`) can hand the body back as a string
    // even when the API sent its own JSON envelope: the message has to survive it.
    const response = new Response(null, { status: 422 })
    try {
      must({
        error:
          '{"error":"validation_failed","message":"Unknown locale.","fields":{"locale":"No."}}',
        response,
      })
      expect.unreachable('must() should have thrown')
    } catch (error) {
      const api = error as ApiError
      expect(api).toBeInstanceOf(ApiError)
      expect(api.code).toBe('validation_failed')
      expect(api.message).toBe('Unknown locale.')
      expect(api.fields).toEqual({ locale: 'No.' })
    }
    // Text that is not the envelope is still just text.
    try {
      must({ error: 'gateway down', response: new Response(null, { status: 502 }) })
      expect.unreachable('must() should have thrown')
    } catch (error) {
      expect((error as ApiError).message).toBe('Quillet answered 502')
    }
  })

  it('must() throws the mapped error with the secret redacted', async () => {
    const { fetch } = fakeApi({
      'GET /api/v1/auth/me': () => [
        422,
        { error: 'validation_failed', message: 'qs_1 bad', fields: { x: 'y' } },
      ],
    })
    const r = await createApi(opts(fetch)).GET('/api/v1/auth/me')
    let thrown: unknown
    try {
      must(r)
    } catch (e) {
      thrown = e
    }
    expect(thrown).toBeInstanceOf(ApiError)
    expect((thrown as ApiError).message).toBe('[redacted] bad')
    expect((thrown as ApiError).fields).toEqual({ x: 'y' })
  })

  it('retries 429 and 503 on GET only, and wraps a thrown fetch', async () => {
    let n = 0
    const { fetch, calls } = fakeApi({
      'GET /api/v1/projects': () => (n++ < 2 ? [503, {}] : [200, []]),
    })
    must(await createApi(opts(fetch)).GET('/api/v1/projects'))
    expect(calls).toHaveLength(3)
    const boom = withRetry(() => {
      throw new TypeError('fetch failed')
    }, 0)
    await expect(boom('https://cms.test/x?secret=1')).rejects.toBeInstanceOf(NetworkError)
  })

  it('puts a document key into the path as a path, not as one encoded blob', () => {
    const route = '/api/v1/projects/{project}/envs/{env}/documents/{key}'
    expect(keyPath(route, { project: 'acme', env: 'main', key: 'docs/intro' })).toBe(
      '/api/v1/projects/acme/envs/main/documents/docs/intro',
    )
    expect(keyPath(route, { project: 'acme', env: 'main', key: '_schemas/hero' })).toBe(
      '/api/v1/projects/acme/envs/main/documents/_schemas/hero',
    )
    // The slashes are the path; everything inside a segment is still escaped.
    expect(keyPath('/x/{key}', { key: 'a b/c?d' })).toBe('/x/a%20b/c%3Fd')
    // A parameter with no value is left as written rather than becoming "undefined".
    expect(keyPath('/x/{key}', {})).toBe('/x/{key}')
  })
})
