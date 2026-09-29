import pc from 'picocolors'
import {
  ApiError,
  AuthError,
  CliError,
  DecisionError,
  NetworkError,
  UsageError,
} from './api/errors.js'
import type { Io } from './io.js'

export interface Column<T> {
  header: string
  value: (row: T) => string | number | null | undefined
  align?: 'left' | 'right'
}

export interface PrinterFlags {
  json: boolean
  quiet: boolean
  color: boolean
}

/** The one line the CLI adds to the API's answer on an owner route (spec §6). */
const OWNER_ROUTE = 'which an API key never has'
const PERSONAL_TOKEN = 'Sign in with a personal token to do this.'

/**
 * Every control character but the line break and the tab, C1 included.
 *
 * Titles, keys, folder names and error messages are the server's, and a terminal acts
 * on what it is sent: an escape sequence in one could clear the screen, rewrite what
 * was printed or retitle the window. What is printed as text is stripped of them; a
 * body asked for as a body (`raw`) and `--json`, whose encoder escapes them, are not.
 */
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g
const plain = (text: string) => text.replace(CONTROL, '')

const cell = (value: string | number | null | undefined) =>
  value === null || value === undefined ? '' : plain(String(value))

const errorCode = (err: CliError): string => {
  if (err instanceof ApiError) return err.code
  if (err instanceof UsageError) return 'usage'
  if (err instanceof AuthError) return 'unauthorized'
  if (err instanceof DecisionError) return 'decision'
  if (err instanceof NetworkError) return 'network'
  return 'error'
}

/**
 * Everything a command says. Human output goes to stdout; progress and errors go
 * to stderr, so `--json` leaves exactly one JSON document on stdout (spec §5.2).
 */
export class Printer {
  private readonly io: Io
  private readonly flags: PrinterFlags
  private readonly c: ReturnType<typeof pc.createColors>

  constructor(io: Io, flags: PrinterFlags) {
    this.io = io
    this.flags = flags
    this.c = pc.createColors(flags.color)
  }

  list<T>(rows: T[], columns: Column<T>[], jsonValue?: unknown): void {
    if (this.flags.json) return this.json(jsonValue ?? rows)
    if (rows.length === 0) return this.io.stdout('(none)\n')
    const cells = rows.map((row) => columns.map((column) => cell(column.value(row))))
    const widths = columns.map((column, i) =>
      Math.max(column.header.length, ...cells.map((row) => row[i].length)),
    )
    // Headers read as a row of labels, so they stay left-aligned whatever the column does.
    const line = (values: string[], aligned: boolean) =>
      values
        .map((value, i) =>
          aligned && columns[i].align === 'right'
            ? value.padStart(widths[i])
            : value.padEnd(widths[i]),
        )
        .join('  ')
        .trimEnd()
    const headers = line(
      columns.map((column) => column.header),
      false,
    )
    this.io.stdout(this.c.bold(headers) + '\n')
    for (const row of cells) this.io.stdout(line(row, true) + '\n')
  }

  show(record: Record<string, unknown>, jsonValue?: unknown): void {
    if (this.flags.json) return this.json(jsonValue ?? record)
    const entries = Object.entries(record)
    const width = Math.max(0, ...entries.map(([key]) => key.length + 1)) + 2
    for (const [key, value] of entries) {
      const shown =
        value === null || value === undefined
          ? ''
          : typeof value === 'object'
            ? JSON.stringify(value)
            : String(value)
      this.io.stdout(`${`${key}:`.padEnd(width)}${plain(shown)}\n`)
    }
  }

  done(summary: string, jsonValue?: unknown): void {
    if (this.flags.json) return this.json(jsonValue ?? { ok: true, summary })
    if (!this.flags.quiet) this.io.stdout(plain(summary) + '\n')
  }

  /** A document body, a generated file, a secret shown once: stdout, untouched. */
  raw(text: string): void {
    this.io.stdout(text)
  }

  /** Lines a command lays out itself — keys, names, results — as text: stripped. */
  text(text: string): void {
    this.io.stdout(plain(text))
  }

  warn(text: string): void {
    this.io.stderr(this.c.yellow(plain(text)) + '\n')
  }

  progress(text: string): void {
    if (this.flags.json || this.flags.quiet) return
    this.io.stderr(this.io.isTTY ? `\r${plain(text)}` : `${plain(text)}\n`)
  }

  json(value: unknown): void {
    this.io.stdout(JSON.stringify(value, null, 2) + '\n')
  }

  error(err: CliError): void {
    const fields = err instanceof ApiError ? err.fields : {}
    // The one sentence the CLI adds to the API's answer. It is as useful to a script
    // as to a person, so `--json` carries it too rather than dropping it on the floor.
    const hint =
      err instanceof AuthError && err.message.includes(OWNER_ROUTE) ? PERSONAL_TOKEN : undefined
    if (this.flags.json) {
      const envelope = {
        error: errorCode(err),
        message: err.message,
        fields,
        ...(hint ? { hint } : {}),
      }
      return this.io.stderr(JSON.stringify(envelope, null, 2) + '\n')
    }
    this.io.stderr(this.c.red(plain(err.message)) + '\n')
    for (const [field, message] of Object.entries(fields)) {
      this.io.stderr(`  ${plain(field)}: ${plain(message)}\n`)
    }
    if (hint) this.io.stderr(hint + '\n')
  }
}
