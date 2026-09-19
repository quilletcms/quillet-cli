import { input, password, confirm as ask } from '@inquirer/prompts'
import { homedir } from 'node:os'

/** The world a command touches: stdio, the environment, the clock and the network. */
export interface Io {
  /** Written as-is: callers add their own '\n'. */
  stdout(text: string): void
  stderr(text: string): void
  readStdin(): Promise<string>
  prompt(q: { message: string; secret?: boolean }): Promise<string>
  confirm(message: string): Promise<boolean>
  isTTY: boolean
  env: NodeJS.ProcessEnv
  cwd: string
  home: string
  fetch: typeof fetch
  now(): Date
  /** The package version, for User-Agent and manifests. */
  version: string
}

/** The process, as the one object every command touches the world through. */
export function realIo(version: string): Io {
  return {
    stdout: (text) => {
      process.stdout.write(text)
    },
    stderr: (text) => {
      process.stderr.write(text)
    },
    readStdin: async () => {
      const chunks: Buffer[] = []
      for await (const chunk of process.stdin) chunks.push(chunk as Buffer)
      return Buffer.concat(chunks).toString('utf8')
    },
    prompt: (q) =>
      q.secret ? password({ message: q.message, mask: '*' }) : input({ message: q.message }),
    confirm: (message) => ask({ message, default: false }),
    isTTY: Boolean(process.stdout.isTTY && process.stdin.isTTY),
    env: process.env,
    cwd: process.cwd(),
    home: process.env.QUILLET_HOME ?? homedir(),
    fetch: globalThis.fetch,
    now: () => new Date(),
    version,
  }
}
