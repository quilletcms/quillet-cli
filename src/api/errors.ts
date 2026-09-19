/** Everything the CLI throws. `exitCode` is what `run()` returns to the shell (spec §5.3). */
export class CliError extends Error {
  readonly exitCode: number

  constructor(message: string, exitCode = 1, options?: { cause?: unknown }) {
    super(message, options)
    this.name = new.target.name
    this.exitCode = exitCode
  }
}

/** Unknown command, bad flag, a missing project or environment. */
export class UsageError extends CliError {
  constructor(message: string) {
    super(message, 2)
  }
}

/** A decision is needed: conflicts, a stale base, an overwrite the person must allow. */
export class DecisionError extends CliError {
  constructor(message: string) {
    super(message, 3)
  }
}

/** No credential, or the credential was refused. */
export class AuthError extends CliError {
  constructor(message: string) {
    super(message, 4)
  }
}

/** A fetch that never answered. The message names the origin and nothing else. */
export class NetworkError extends CliError {
  constructor(message: string, cause?: unknown) {
    super(message, 1, { cause })
  }
}

/** A refusal from the API, carrying the envelope's code, 422 `fields` and the rest as details. */
export class ApiError extends CliError {
  readonly status: number
  readonly code: string
  readonly fields: Record<string, string>
  readonly details: Record<string, unknown>

  constructor(
    message: string,
    init: {
      status: number
      code: string
      fields?: Record<string, string>
      details?: Record<string, unknown>
      exitCode?: number
    },
  ) {
    super(message, init.exitCode ?? (init.status === 409 ? 3 : 1))
    this.status = init.status
    this.code = init.code
    this.fields = init.fields ?? {}
    this.details = init.details ?? {}
  }
}

/** Replaces every occurrence of the secret. A missing or empty secret changes nothing. */
export function redact(text: string, secret: string | undefined): string {
  return secret ? text.split(secret).join('[redacted]') : text
}

function redactDeep(value: unknown, secret: string | undefined): unknown {
  if (typeof value === 'string') return redact(value, secret)
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, secret))
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, redactDeep(v, secret)]),
    )
  }
  return value
}

/**
 * The mapping over an already-parsed envelope (or any non-envelope body).
 * 401 and every 403 are credential problems (exit 4); 409 is a decision (exit 3); the rest exit 1.
 */
export function errorFromEnvelope(
  status: number,
  body: unknown,
  secret?: string,
): ApiError | AuthError {
  let code = `http_${status}`
  let message = `Quillet answered ${status}`
  let fields: Record<string, string> = {}
  let details: Record<string, unknown> = {}
  if (body && typeof body === 'object' && typeof (body as { error?: unknown }).error === 'string') {
    const { error, message: sentence, fields: f, ...rest } = body as Record<string, unknown>
    code = error as string
    if (typeof sentence === 'string') message = sentence
    if (f && typeof f === 'object') fields = redactDeep(f, secret) as Record<string, string>
    details = redactDeep(rest, secret) as Record<string, unknown>
  }
  message = redact(message, secret)
  if (status === 401 || status === 403) return new AuthError(message)
  return new ApiError(message, { status, code, fields, details })
}

/** The same mapping over a `Response` whose body has not been read yet. */
export async function errorFromResponse(
  res: Response,
  secret?: string,
): Promise<ApiError | AuthError> {
  const text = await res.text().catch(() => '')
  let body: unknown = null
  try {
    body = JSON.parse(text)
  } catch {
    // not JSON: the status alone becomes the code and the message
  }
  return errorFromEnvelope(res.status, body, secret)
}
