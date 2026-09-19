import { describe, expect, it } from 'vitest'
import {
  ApiError,
  AuthError,
  CliError,
  DecisionError,
  UsageError,
  errorFromResponse,
  redact,
} from '../../src/api/errors.js'

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })

describe('errorFromResponse', () => {
  it('maps the envelope, keeps 422 fields, and picks the exit code by status', async () => {
    const e = await errorFromResponse(
      json(422, {
        error: 'validation_failed',
        message: 'Bad.',
        fields: { locale: 'Unknown locale.' },
      }),
    )
    expect(e).toBeInstanceOf(ApiError)
    expect(e).toMatchObject({
      status: 422,
      code: 'validation_failed',
      exitCode: 1,
      fields: { locale: 'Unknown locale.' },
    })
    expect(
      (await errorFromResponse(json(409, { error: 'in_use', message: 'Used.', usedBy: [] })))
        .exitCode,
    ).toBe(3)
    expect(
      await errorFromResponse(json(401, { error: 'unauthorized', message: 'Invalid API key.' })),
    ).toBeInstanceOf(AuthError)
    expect(
      (
        await errorFromResponse(
          json(403, {
            error: 'forbidden',
            message: 'This needs the owner role, which an API key never has.',
          }),
        )
      ).exitCode,
    ).toBe(4)
    expect(
      (
        await errorFromResponse(
          json(403, { error: 'forbidden', message: 'This needs the content:write scope.' }),
        )
      ).exitCode,
    ).toBe(4)
    expect(
      (await errorFromResponse(json(404, { error: 'not_found', message: 'No.' }))).exitCode,
    ).toBe(1)
    const html = (await errorFromResponse(new Response('<html>', { status: 502 }))) as ApiError
    expect(html.code).toBe('http_502')
  })

  it('redacts the secret from message and details', async () => {
    const e = await errorFromResponse(
      json(401, { error: 'unauthorized', message: 'Key qs_abc is wrong', echo: 'qs_abc' }),
      'qs_abc',
    )
    expect(e.message).toBe('Key [redacted] is wrong')
    // A 401 becomes an AuthError, whose message is the whole story, so the details of a
    // refusal that keeps them are checked on a status that does: 422.
    const detailed = (await errorFromResponse(
      json(422, {
        error: 'validation_failed',
        message: 'Key qs_abc is wrong',
        echo: 'qs_abc',
        fields: { key: 'qs_abc is wrong' },
      }),
      'qs_abc',
    )) as ApiError
    expect(detailed.message).toBe('Key [redacted] is wrong')
    expect(JSON.stringify(detailed.details)).not.toContain('qs_abc')
    expect(JSON.stringify(detailed.fields)).not.toContain('qs_abc')
  })
})

describe('classes', () => {
  it('carry exit codes', () => {
    expect(new CliError('x').exitCode).toBe(1)
    expect(new UsageError('x').exitCode).toBe(2)
    expect(new DecisionError('x').exitCode).toBe(3)
    expect(new AuthError('x').exitCode).toBe(4)
    expect(redact('a s b', 's')).toBe('a [redacted] b')
  })
})
