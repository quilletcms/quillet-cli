import { Command, CommanderError, Option } from 'commander'
import { createApi, type Api } from './api/client.js'
import { AuthError, CliError, UsageError } from './api/errors.js'
import {
  loadConfig,
  requireApiUrl,
  requireEnv,
  requireProject,
  type Config,
  type ConfigFlags,
} from './config.js'
import { resolveCredential } from './credentials.js'
import { describe, describeRoot, findCommand, longNames } from './help.js'
import type { Io } from './io.js'
import { Printer } from './output.js'

export interface GlobalFlags extends ConfigFlags {
  key?: string
  json: boolean
  yes: boolean
  quiet: boolean
  verbose: boolean
}

/** What a command reads the world through. Everything but `out` is resolved on demand. */
export interface Context {
  io: Io
  flags: GlobalFlags
  config(): Config
  api(): Api
  apiUrl(): string
  project(): string
  env(): string
  locale(): string | undefined
  out: Printer
  confirm(question: string): Promise<void>
}

/** One family of commands (`content`, `assets`, `sync`), registered into the program. */
export interface CommandGroup {
  register(program: Command, ctx: Context): void
}

/**
 * The flags every command accepts (spec §6). They carry no default, so the value
 * found nearest the command the person typed wins in `flagsOf`.
 */
export const globalOptions = () => [
  new Option('--api-url <url>', 'the CMS to talk to'),
  new Option('--project <slug>', 'the project to work in'),
  new Option('--env <key>', 'the environment to work in'),
  new Option('--locale <locale>', 'the locale to work in'),
  new Option('--key <keyId:secret>', 'a credential for this run only'),
  new Option('--json', 'machine-readable output'),
  new Option('--yes', 'skip confirmations'),
  new Option('--quiet', 'no summary line'),
  new Option('--verbose', 'log each request to stderr'),
]

/**
 * Commander gives an option to the command it follows, so `quillet content list --json`
 * needs `--json` on `list` as much as on `quillet`. A group that defines a flag of its
 * own under one of these names keeps it.
 */
function addGlobalOptions(command: Command): void {
  for (const option of globalOptions()) {
    if (!command.options.some((existing) => existing.long === option.long))
      command.addOption(option)
  }
  for (const child of command.commands) addGlobalOptions(child)
}

/** The value typed nearest the command wins: `quillet --env dev envs show --env main`. */
function flagsOf(command: Command): GlobalFlags {
  const found: Record<string, unknown> = {}
  for (let c: Command | null = command; c; c = c.parent) {
    for (const [name, value] of Object.entries(c.opts())) {
      if (!(name in found) && value !== undefined) found[name] = value
    }
  }
  const text = (name: string) =>
    typeof found[name] === 'string' ? (found[name] as string) : undefined
  return {
    apiUrl: text('apiUrl'),
    project: text('project'),
    env: text('env'),
    locale: text('locale'),
    key: text('key'),
    json: found.json === true,
    yes: found.yes === true,
    quiet: found.quiet === true,
    verbose: found.verbose === true,
  }
}

function context(io: Io, flags: GlobalFlags): Context {
  let config: Config | undefined
  let api: Api | undefined
  const out = new Printer(io, {
    json: flags.json,
    quiet: flags.quiet,
    color: io.isTTY && !io.env.NO_COLOR,
  })
  let warnedPlain = false
  const ctx: Context = {
    io,
    flags,
    out,
    config: () => (config ??= loadConfig(flags, io)),
    apiUrl: () => {
      const apiUrl = requireApiUrl(ctx.config())
      // Allowed, because a CMS on a private network is often plain http, but never
      // silent: every request carries the key, and over http anyone on the path reads it.
      if (!warnedPlain && plainAcrossNetwork(apiUrl)) {
        warnedPlain = true
        out.warn(
          `${apiUrl} is plain http: the key crosses the network unencrypted. Use https unless the network is your own.`,
        )
      }
      return apiUrl
    },
    project: () => requireProject(ctx.config()),
    env: () => requireEnv(ctx.config()),
    locale: () => ctx.config().locale,
    api: () => {
      if (api) return api
      const apiUrl = ctx.apiUrl()
      const credential = resolveCredential(io, apiUrl, flags.key)
      if (!credential) {
        throw new AuthError(
          `No credential for ${apiUrl}. Run quillet login for ${apiUrl}, or set QUILLET_MANAGEMENT_KEY.`,
        )
      }
      // The method, the path and the status: never a header, never a body (spec §5.2).
      const fetchImpl: typeof fetch = flags.verbose
        ? async (input, init) => {
            const request = input instanceof Request ? input : new Request(input, init)
            const response = await io.fetch(input, init)
            io.stderr(`${request.method} ${new URL(request.url).pathname} ${response.status}\n`)
            return response
          }
        : io.fetch
      return (api = createApi({ apiUrl, credential, fetch: fetchImpl, version: io.version }))
    },
    confirm: async (question) => {
      if (flags.yes) return
      if (!io.isTTY) throw new UsageError(`${question} Pass --yes to confirm without a terminal.`)
      if (!(await io.confirm(question))) throw new CliError('Cancelled.')
    },
  }
  return ctx
}

/**
 * `quillet help [names...]`, in place of the help command commander offers: the same
 * prose as `--help`, and under `--json` the command tree as one document, so a script
 * or a model can read the surface off the tool rather than out of the README.
 *
 * It answers from the program commander has already built: no config file, no
 * credential, nothing to sign in for.
 */
function registerHelp(program: Command, io: Io): void {
  program
    .command('help [names...]')
    .description('show help for a command; --json describes the tree')
    .action((names: string[], _options: unknown, command: Command) => {
      const target = names.length === 0 ? program : findCommand(program, names)
      if (!target) throw new UsageError(`unknown command '${names.join(' ')}'`)
      // `--json` counts wherever it was typed: `quillet --json help` as much as
      // `quillet help --json`, which is what walking the parents gives.
      if (!flagsOf(command).json) {
        target.outputHelp()
        return
      }
      const document =
        target === program
          ? describeRoot(program, globalOptions(), io.version)
          : describe(target, longNames(globalOptions()))
      new Printer(io, { json: true, quiet: false, color: false }).json(document)
    })
}

/** An `http://` origin that is not this machine: the one case the key travels in clear. */
function plainAcrossNetwork(apiUrl: string): boolean {
  const url = new URL(apiUrl)
  if (url.protocol !== 'http:') return false
  return !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
}

/** Parses `argv`, runs the command, and answers with the exit code (spec §5.3). */
export async function run(argv: string[], io: Io, groups?: CommandGroup[]): Promise<number> {
  // Under --json the answer is JSON on stderr, so commander's own prose is held back
  // until the catch below decides whether it becomes an envelope (spec §5.2).
  const wantsJson = argv.includes('--json')
  const program = new Command('quillet')
    .description('The Quillet CMS command line')
    .version(io.version, '-V, --version')
    // `help` is this CLI's own below, so that `--json` describes the tree.
    .helpCommand(false)
    .exitOverride()
    .configureOutput({
      writeOut: (s) => io.stdout(s),
      writeErr: (s) => {
        if (!wantsJson) io.stderr(s)
      },
    })
    .showHelpAfterError()

  let ctx: Context | undefined
  program.hook('preAction', (_program, actionCommand) => {
    ctx = context(io, flagsOf(actionCommand))
  })

  const list = groups ?? (await import('./commands/index.js')).groups
  // Commander resolves the flags only while parsing, after every group has registered:
  // the proxy lets a group's action read `ctx.project()` against the context of this run.
  const lazy = new Proxy({} as Context, {
    get: (_target, property) => {
      if (!ctx) {
        throw new Error(
          `the context is only there while a command runs: read ctx.${String(property)} inside the action, not while registering`,
        )
      }
      return (ctx as unknown as Record<PropertyKey, unknown>)[property]
    },
  })
  for (const group of list) group.register(program, lazy)
  registerHelp(program, io)
  addGlobalOptions(program)

  try {
    await program.parseAsync(argv, { from: 'user' })
    return 0
  } catch (err) {
    if (err instanceof CommanderError) {
      const asked =
        err.code === 'commander.help' ||
        err.code === 'commander.helpDisplayed' ||
        err.code === 'commander.version'
      if (asked) return 0
      if (wantsJson) {
        // The prose commander wrote is dropped: under --json the refusal is the envelope.
        const message = err.message.replace(/^error: /, '') || 'Usage.'
        new Printer(io, { json: true, quiet: false, color: false }).error(new UsageError(message))
      }
      return 2
    }
    const printer =
      ctx?.out ?? new Printer(io, { json: argv.includes('--json'), quiet: false, color: false })
    if (err instanceof CliError) {
      printer.error(err)
      return err.exitCode
    }
    printer.error(new CliError(err instanceof Error ? err.message : String(err)))
    return 1
  }
}
