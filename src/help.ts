import type { Command, Option } from 'commander'

/** One positional word a command takes, as `<key>` or `[prefix]` or `<keys...>`. */
export interface ArgumentDescription {
  name: string
  required: boolean
  variadic: boolean
  description: string
}

/**
 * One flag. `flags` is commander's own spelling (`--file <path>`), so whether the flag
 * takes a value is already there to read; `required` is about the flag itself, which a
 * caller cannot see any other way: true when the command refuses to run without it.
 */
export interface OptionDescription {
  flags: string
  description: string
  required: boolean
  default?: unknown
  choices?: string[]
}

/** A command, and under it the commands it groups, in the order `--help` prints them. */
export interface CommandDescription {
  name: string
  description: string
  aliases: string[]
  arguments: ArgumentDescription[]
  options: OptionDescription[]
  commands: CommandDescription[]
}

/** The whole tree: the root, plus the flags every command shares and the version. */
export interface RootDescription extends CommandDescription {
  globalOptions: OptionDescription[]
  version: string
}

/**
 * Commander's own furniture, which describes the tool rather than the work: the help
 * command it offers under every group, and the two flags it answers itself.
 */
const HELP_COMMAND = 'help'
const BUILT_IN_FLAGS = new Set(['--help', '--version'])

const describeOption = (option: Option): OptionDescription => ({
  flags: option.flags,
  description: option.description,
  required: option.mandatory === true,
  ...(option.defaultValue === undefined ? {} : { default: option.defaultValue as unknown }),
  ...(option.argChoices ? { choices: [...option.argChoices] } : {}),
})

/**
 * A command as JSON, reading what commander already knows. `globalFlags` holds the long
 * names of the flags `addGlobalOptions` copies onto every command: they are the same nine
 * everywhere, so each command's own options are what is left once they are taken out.
 */
export function describe(command: Command, globalFlags: Set<string>): CommandDescription {
  return {
    name: command.name(),
    description: command.description(),
    aliases: command.aliases(),
    arguments: command.registeredArguments.map((argument) => ({
      name: argument.name(),
      required: argument.required,
      variadic: argument.variadic,
      description: argument.description,
    })),
    options: command.options
      .filter((option) => {
        const long = option.long
        return !long || !(globalFlags.has(long) || BUILT_IN_FLAGS.has(long))
      })
      .map(describeOption),
    commands: command.commands
      .filter((child) => child.name() !== HELP_COMMAND)
      .map((child) => describe(child, globalFlags)),
  }
}

/** The root document: the tree, the nine shared flags listed once, and the version. */
export function describeRoot(
  program: Command,
  globalOptions: Option[],
  version: string,
): RootDescription {
  const globalFlags = longNames(globalOptions)
  return {
    ...describe(program, globalFlags),
    globalOptions: globalOptions.map(describeOption),
    version,
  }
}

/** The long names of a set of options, as `describe` wants them. */
export const longNames = (options: Option[]): Set<string> =>
  new Set(options.map((option) => option.long).filter((long): long is string => Boolean(long)))

/**
 * The command `names` points at, as `quillet help content put` names it. A group and its
 * subcommand are two words; an alias names the same command its name does.
 */
export function findCommand(program: Command, names: string[]): Command | undefined {
  let found: Command = program
  for (const name of names) {
    const child: Command | undefined = found.commands.find(
      (candidate) => candidate.name() === name || candidate.aliases().includes(name),
    )
    if (!child || child.name() === HELP_COMMAND) return undefined
    found = child
  }
  return found
}
