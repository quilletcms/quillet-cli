import { describe, expect, it } from 'vitest'
import { ApiError, AuthError, UsageError } from '../src/api/errors.js'
import { Printer } from '../src/output.js'
import { fakeIo, stderrOf, stdoutOf } from './helpers/fake-io.js'

const rows = [
  { key: 'docs/intro', locale: 'en-US', version: 4 },
  { key: 'docs/guides/start', locale: 'en-US', version: 12 },
]
const cols = [
  { header: 'KEY', value: (r: (typeof rows)[0]) => r.key },
  { header: 'LOCALE', value: (r: (typeof rows)[0]) => r.locale },
  { header: 'V', value: (r: (typeof rows)[0]) => r.version, align: 'right' as const },
]

describe('Printer', () => {
  it('lists as aligned columns with headers, and (none) when empty', () => {
    const io = fakeIo()
    new Printer(io, { json: false, quiet: false, color: false }).list(rows, cols)
    expect(stdoutOf(io)).toBe(
      'KEY                LOCALE  V\ndocs/intro         en-US    4\ndocs/guides/start  en-US   12\n',
    )
    const empty = fakeIo()
    new Printer(empty, { json: false, quiet: false, color: false }).list([], cols)
    expect(stdoutOf(empty)).toBe('(none)\n')
  })
  it('--json prints exactly one JSON document and nothing else on stdout', () => {
    const io = fakeIo()
    const p = new Printer(io, { json: true, quiet: false, color: false })
    p.progress('working')
    p.warn('careful')
    p.list(rows, cols)
    expect(JSON.parse(stdoutOf(io))).toEqual(rows)
    expect(stderrOf(io)).toContain('careful')
    expect(stderrOf(io)).not.toContain('working')
  })
  it('show, done and quiet', () => {
    const io = fakeIo()
    const p = new Printer(io, { json: false, quiet: false, color: false })
    p.show({ slug: 'acme', locales: ['en-US', 'de-DE'], limits: { assetMaxBytes: 1 } })
    p.done('Published docs/intro (en-US) v4.')
    expect(stdoutOf(io)).toBe(
      'slug:     acme\nlocales:  ["en-US","de-DE"]\nlimits:   {"assetMaxBytes":1}\nPublished docs/intro (en-US) v4.\n',
    )
    const q = fakeIo()
    new Printer(q, { json: false, quiet: true, color: false }).done('x')
    expect(stdoutOf(q)).toBe('')
  })
  it('raw goes to stdout untouched, progress overwrites a line on a TTY', () => {
    const io = fakeIo({ isTTY: true })
    const p = new Printer(io, { json: false, quiet: false, color: false })
    p.raw('# Title\n\nBody without a newline of its own')
    p.progress('12 of 40')
    expect(stdoutOf(io)).toBe('# Title\n\nBody without a newline of its own')
    expect(stderrOf(io)).toBe('\r12 of 40')
    const piped = fakeIo()
    new Printer(piped, { json: false, quiet: false, color: false }).progress('12 of 40')
    expect(stderrOf(piped)).toBe('12 of 40\n')
  })
  it('errors: human with fields, json envelope', () => {
    const io = fakeIo()
    new Printer(io, { json: false, quiet: false, color: false }).error(
      new ApiError('Bad.', {
        status: 422,
        code: 'validation_failed',
        fields: { locale: 'Unknown locale.' },
      }),
    )
    expect(stderrOf(io)).toBe('Bad.\n  locale: Unknown locale.\n')
    const j = fakeIo()
    new Printer(j, { json: true, quiet: false, color: false }).error(new UsageError('No project.'))
    expect(JSON.parse(stderrOf(j))).toEqual({ error: 'usage', message: 'No project.', fields: {} })
  })
  it('tells an owner route refused a key how to sign in (spec §6)', () => {
    const io = fakeIo()
    const owner = new AuthError('This needs the owner role, which an API key never has.')
    new Printer(io, { json: false, quiet: false, color: false }).error(owner)
    expect(stderrOf(io)).toBe(
      'This needs the owner role, which an API key never has.\nSign in with a personal token to do this.\n',
    )
    const plain = fakeIo()
    new Printer(plain, { json: false, quiet: false, color: false }).error(new AuthError('nope'))
    expect(stderrOf(plain)).toBe('nope\n')

    // The same sentence under --json, as a field of its own: a script reads it too.
    const j = fakeIo()
    new Printer(j, { json: true, quiet: false, color: false }).error(owner)
    expect(JSON.parse(stderrOf(j))).toEqual({
      error: 'unauthorized',
      message: 'This needs the owner role, which an API key never has.',
      fields: {},
      hint: 'Sign in with a personal token to do this.',
    })
    // And no `hint` key at all on an error that has none.
    const other = fakeIo()
    new Printer(other, { json: true, quiet: false, color: false }).error(new AuthError('nope'))
    expect(JSON.parse(stderrOf(other))).not.toHaveProperty('hint')
  })
  it('colours the message and the headers when colour is on', () => {
    const io = fakeIo()
    const p = new Printer(io, { json: false, quiet: false, color: true })
    p.error(new UsageError('No project.'))
    p.warn('careful')
    expect(stderrOf(io)).toBe('\x1b[31mNo project.\x1b[39m\n\x1b[33mcareful\x1b[39m\n')
  })
})

describe('text the server wrote', () => {
  // A title, a key or an error message is the server's, and a terminal acts on what it
  // is sent: an escape sequence in one could rewrite the screen or the window title.
  const hostile = 'Intro\u001b]0;pwned\u0007\u001b[2J\u009b31m\u0000done'
  const clean = 'Intro]0;pwned[2J31mdone'

  it('reaches the terminal with its control characters taken out', () => {
    const io = fakeIo()
    const out = new Printer(io, { json: false, quiet: false, color: false })
    out.list([{ title: hostile }], [{ header: 'TITLE', value: (r) => r.title }])
    out.show({ title: hostile })
    out.done(`Saved ${hostile}.`)
    out.text(`kept ${hostile} (en-US)\n`)
    out.warn(hostile)
    out.progress(hostile)
    out.error(new ApiError(hostile, { status: 400, code: 'bad', fields: { title: hostile } }))
    const everything = stdoutOf(io) + stderrOf(io)
    // eslint-disable-next-line no-control-regex
    expect(everything).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/)
    expect(stdoutOf(io)).toContain(clean)
    expect(stderrOf(io)).toContain(`  title: ${clean}`)
  })

  it('keeps line breaks and tabs, and leaves a body and --json as they are', () => {
    const io = fakeIo()
    const out = new Printer(io, { json: false, quiet: false, color: false })
    out.done('one\n\ttwo')
    out.raw('\u001b[1mbody\u001b[0m')
    expect(stdoutOf(io)).toBe('one\n\ttwo\n\u001b[1mbody\u001b[0m')
    const j = fakeIo()
    new Printer(j, { json: true, quiet: false, color: false }).json({ title: hostile })
    expect(JSON.parse(stdoutOf(j))).toEqual({ title: hostile })
  })
})
