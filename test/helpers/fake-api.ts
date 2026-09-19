export type Answer = [number, unknown?, Record<string, string>?]

export type Route = (req: {
  method: string
  path: string
  url: URL
  headers: Headers
  body: unknown
  raw: Request
}) => Answer | Promise<Answer>

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })

/**
 * A fetch that answers from a table. Keys are `'GET /api/v1/projects'`; a trailing `*`
 * matches the rest of the path. An unmatched call answers 404 in the API's envelope.
 * A route that answers with a `Uint8Array` or a string sends it as the raw body.
 */
export function fakeApi(routes: Record<string, Route>) {
  const calls: Array<{ method: string; path: string; body: unknown; headers: Headers }> = []
  const table = Object.entries(routes).map(([k, fn]) => {
    const [method, pattern] = k.split(' ')
    const prefix = pattern.endsWith('*') ? pattern.slice(0, -1) : null
    return { method, pattern, prefix, fn }
  })
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = input instanceof Request ? input : new Request(input, init)
    const url = new URL(raw.url)
    const method = raw.method.toUpperCase()
    const type = raw.headers.get('content-type') ?? ''
    // A gzipped or binary body is handed over as bytes: the route decodes it, the way
    // the CMS's own parser does, rather than the helper guessing from the content type.
    const binary = raw.headers.get('content-encoding') !== null || type.includes('octet-stream')
    const body =
      raw.body === null
        ? undefined
        : binary
          ? new Uint8Array(await raw.clone().arrayBuffer())
          : type.includes('json')
            ? await raw.clone().json()
            : type.includes('multipart')
              ? await raw.clone().formData()
              : await raw.clone().text()
    calls.push({ method, path: url.pathname, body, headers: raw.headers })
    const hit = table.find(
      (r) =>
        r.method === method &&
        (r.prefix !== null ? url.pathname.startsWith(r.prefix) : url.pathname === r.pattern),
    )
    if (!hit) {
      return json(404, {
        error: 'not_found',
        message: `No route in the fake for ${method} ${url.pathname}`,
      })
    }
    const [status, answer, headers] = await hit.fn({
      method,
      path: url.pathname,
      url,
      headers: raw.headers,
      body,
      raw,
    })
    if (typeof answer === 'string') return new Response(answer, { status, headers })
    // A copy, so the body is backed by a plain ArrayBuffer rather than a shared one.
    if (answer instanceof Uint8Array) {
      return new Response(new Uint8Array(answer), { status, headers })
    }
    return json(status, answer ?? null, headers)
  }) as typeof fetch
  return { fetch: fetchImpl, calls }
}
