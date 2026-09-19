import createClient from 'openapi-fetch'
import type { PathSerializer } from 'openapi-fetch'
import type { paths } from './schema.js'
import { NetworkError, errorFromEnvelope } from './errors.js'

export type Api = ReturnType<typeof createClient<paths>>

export interface ApiOptions {
  apiUrl: string
  credential?: { keyId: string; secret: string }
  fetch: typeof fetch
  version: string
  sleep?: (ms: number) => Promise<void>
}

/**
 * The one way a document key goes into a URL.
 *
 * A key is a slash-separated path the API substitutes into the route as written,
 * while openapi-fetch's own serializer calls `encodeURIComponent` on the whole
 * value and would send `docs/intro` as `docs%2Fintro`. Each segment is encoded on
 * its own instead: the slashes stay slashes and anything inside a segment is still
 * escaped. Pass it as `pathSerializer` on any route with a `{key}`.
 */
export const keyPath: PathSerializer = (pathname, params) =>
  pathname.replace(/\{([^{}]+)\}/g, (match, name: string) => {
    const value = params[name]
    if (value === undefined || value === null) return match
    return String(value)
      .split('/')
      .map((segment) => encodeURIComponent(segment))
      .join('/')
  })

const MAX_DELAY = 5000

const delay = (res: Response, attempt: number) => {
  const h = Number(res.headers.get('retry-after'))
  return Number.isFinite(h) && h > 0
    ? Math.min(h * 1000, MAX_DELAY)
    : Math.min(250 * 2 ** attempt, MAX_DELAY)
}

/** 429 and 503 retried for GET and HEAD; a thrown fetch becomes NetworkError naming the origin only. */
export function withRetry(
  fetchImpl: typeof fetch,
  attempts: number,
  sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
    for (let attempt = 0; ; attempt++) {
      let res: Response
      try {
        res = await fetchImpl(input, init)
      } catch (cause) {
        throw new NetworkError(`Could not reach ${new URL(url).origin}`, cause)
      }
      const retryable =
        (method === 'GET' || method === 'HEAD') && (res.status === 429 || res.status === 503)
      if (!retryable || attempt >= attempts) return res
      await res.body?.cancel().catch(() => {})
      await sleep(delay(res, attempt))
    }
  }) as typeof fetch
}

let currentSecret: string | undefined

/** The typed client: basic auth, a user agent, retries, and errors `must()` maps. */
export function createApi(options: ApiOptions): Api {
  currentSecret = options.credential?.secret
  const api = createClient<paths>({
    baseUrl: options.apiUrl.replace(/\/+$/, ''),
    fetch: withRetry(options.fetch, 2, options.sleep),
  })
  api.use({
    onRequest({ request }) {
      if (options.credential) {
        const pair = `${options.credential.keyId}:${options.credential.secret}`
        request.headers.set('authorization', `Basic ${btoa(pair)}`)
      }
      request.headers.set('user-agent', `quillet-cli/${options.version}`)
      return request
    },
  })
  return api
}

/**
 * Unwraps an openapi-fetch result or throws the mapped error. Call as
 * `must(await api.GET(...))`. openapi-fetch has already parsed a JSON error
 * body into `result.error`, so the mapping is synchronous.
 *
 * A `parseAs: 'text'` call is the exception: its refusal arrives as a string
 * even when the API sent its own JSON envelope, so a body that parses is parsed
 * and the API's `error` code and message survive.
 */
export function must<T>(result: { data?: T; error?: unknown; response: Response }): T {
  if (result.response.ok) return result.data as T
  const body = typeof result.error === 'string' ? jsonOrText(result.error) : result.error
  throw errorFromEnvelope(result.response.status, body, currentSecret)
}

const jsonOrText = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}
