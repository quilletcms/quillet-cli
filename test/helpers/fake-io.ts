import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Io } from '../../src/io.js'

/**
 * The world a command sees in a test: every write collected, every prompt recorded, a
 * temporary home, and a fetch that answers 599 until one is handed in.
 */
export function fakeIo(
  over: Partial<{
    env: NodeJS.ProcessEnv
    cwd: string
    home: string
    isTTY: boolean
    stdin: string
    answers: string[]
    confirms: boolean[]
    fetch: typeof fetch
    now: Date
  }> = {},
) {
  const out: string[] = []
  const err: string[] = []
  const prompts: string[] = []
  const answers = [...(over.answers ?? [])]
  const confirms = [...(over.confirms ?? [])]
  const home = over.home ?? mkdtempSync(join(tmpdir(), 'quillet-cli-home-'))
  const io: Io & { out: string[]; err: string[]; prompts: string[] } = {
    out,
    err,
    prompts,
    stdout: (t) => {
      out.push(t)
    },
    stderr: (t) => {
      err.push(t)
    },
    readStdin: async () => over.stdin ?? '',
    prompt: async (q) => {
      prompts.push(q.message)
      const answer = answers.shift()
      if (answer === undefined) throw new Error(`no answer for prompt: ${q.message}`)
      return answer
    },
    confirm: async (m) => {
      prompts.push(m)
      const answer = confirms.shift()
      if (answer === undefined) throw new Error(`no answer for confirm: ${m}`)
      return answer
    },
    isTTY: over.isTTY ?? false,
    env: over.env ?? {},
    cwd: over.cwd ?? mkdtempSync(join(tmpdir(), 'quillet-cli-cwd-')),
    home,
    fetch: over.fetch ?? (async () => new Response(null, { status: 599 })),
    now: () => over.now ?? new Date('2026-09-18T12:00:00Z'),
    version: '0.1.0',
  }
  return io
}

export const stdoutOf = (io: { out: string[] }) => io.out.join('')
export const stderrOf = (io: { err: string[] }) => io.err.join('')
