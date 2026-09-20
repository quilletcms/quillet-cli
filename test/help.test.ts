import { describe, expect, it } from 'vitest'
import { groups } from '../src/commands/index.js'
import type { CommandDescription, RootDescription } from '../src/help.js'
import { run } from '../src/main.js'
import { fakeIo, stderrOf, stdoutOf } from './helpers/fake-io.js'

/** Every command the CLI ships, in the order the groups register them (help order). */
const TREE = [
  'login',
  'logout',
  'whoami',
  'projects',
  'envs',
  'content',
  'publish',
  'unpublish',
  'schemas',
  'types',
  'assets',
  'folders',
  'init',
  'diff',
  'status',
  'push',
  'pull',
  'backup',
  'restore',
]

const GLOBAL_FLAGS = [
  '--api-url',
  '--project',
  '--env',
  '--locale',
  '--key',
  '--json',
  '--yes',
  '--quiet',
  '--verbose',
]

/** The real tree, described: `run` with the groups the package ships. */
async function describeTree(...argv: string[]) {
  const io = fakeIo()
  const code = await run(argv, io, groups)
  return { code, io, stdout: stdoutOf(io), stderr: stderrOf(io) }
}

const child = (parent: CommandDescription, name: string) => {
  const found = parent.commands.find((command) => command.name === name)
  expect(found, `${name} is missing from ${parent.name}`).toBeDefined()
  return found as CommandDescription
}

describe('quillet help --json', () => {
  it('describes the whole tree, in help order, with the shared flags listed once', async () => {
    const { code, stdout, stderr } = await describeTree('help', '--json')
    expect(code).toBe(0)
    expect(stderr).toBe('')
    // Exactly one JSON document on stdout, and nothing else (spec §5.2).
    const root = JSON.parse(stdout) as RootDescription
    expect(stdout.trimEnd()).toBe(JSON.stringify(root, null, 2))
    expect(root.name).toBe('quillet')
    expect(root.version).toBe('0.1.0')
    expect(root.globalOptions.map((option) => option.flags.split(' ')[0])).toEqual(GLOBAL_FLAGS)
    expect(root.commands.map((command) => command.name)).toEqual(TREE)
    // The root's own options are the shared nine and commander's --version: none is its own.
    expect(root.options).toEqual([])
    // `help` describes the tree; it is not part of it, and neither is commander's own.
    expect(root.commands.some((command) => command.name === 'help')).toBe(false)
  })

  it("carries the arguments and each command's own options, and no global flag", async () => {
    const root = JSON.parse((await describeTree('help', '--json')).stdout) as RootDescription
    const content = child(root, 'content')
    expect(content.commands.map((command) => command.name)).toContain('put')
    const put = child(content, 'put')
    expect(put.arguments).toEqual([
      { name: 'key', required: true, variadic: false, description: 'the document key' },
    ])
    expect(put.options.map((option) => option.flags.split(' ')[0])).toEqual([
      '--file',
      '--type',
      '--title',
      '--tags',
      '--schema',
      '--message',
      '--if-match',
    ])
    // `--file` is a requiredOption: the flag itself has to be typed.
    expect(put.options[0].required).toBe(true)
    expect(put.options[1].required).toBe(false)
    for (const flag of GLOBAL_FLAGS) {
      expect(put.options.some((option) => option.flags.startsWith(flag))).toBe(false)
    }
    expect(child(root, 'restore').arguments[0]).toMatchObject({ name: 'archive', required: true })
    expect(child(root, 'publish').arguments[0]).toMatchObject({ name: 'keys', variadic: true })
    // A default and a choice list travel with the option that has them.
    const workQueue = child(content, 'work-queue')
    expect(workQueue.options[0]).toMatchObject({ flags: '--view <view>', default: 'unpublished' })
  })

  it('carries a flag the moment a command grows one, having been told nothing', async () => {
    const root = JSON.parse((await describeTree('help', '--json')).stdout) as RootDescription
    const content = child(root, 'content')
    expect(child(content, 'list').options.map((option) => option.flags)).toEqual([
      '--type <type>',
      '--all-locales',
      '--include-index',
    ])
    const restore = child(content, 'restore')
    expect(restore.arguments.map((argument) => argument.name)).toEqual(['key', 'version'])
    expect(restore.options.map((option) => option.flags)).toEqual(['--publish'])
    // The tree is read off commander, so `--help` and the document cannot drift apart.
    const printed = await describeTree('help', 'content', 'restore')
    expect(printed.stdout).toContain('--publish')
  })

  it('scopes to a group or to one command, and refuses a name it has no command for', async () => {
    const root = JSON.parse((await describeTree('help', '--json')).stdout) as RootDescription
    const scoped = await describeTree('help', 'content', '--json')
    expect(scoped.code).toBe(0)
    expect(JSON.parse(scoped.stdout)).toEqual(child(root, 'content'))
    // A nested name is two positional words.
    const put = await describeTree('help', 'content', 'put', '--json')
    expect(put.code).toBe(0)
    expect(JSON.parse(put.stdout)).toEqual(child(child(root, 'content'), 'put'))
    // `--json` counts wherever it was typed.
    const before = await describeTree('--json', 'help', 'content')
    expect(JSON.parse(before.stdout)).toEqual(child(root, 'content'))
    const nope = await describeTree('help', 'nope', '--json')
    expect(nope.code).toBe(2)
    expect(nope.stdout).toBe('')
    expect(JSON.parse(nope.stderr)).toEqual({
      error: 'usage',
      message: "unknown command 'nope'",
      fields: {},
    })
  })

  it("prints commander's own help without --json", async () => {
    const root = await describeTree('help')
    expect(root.code).toBe(0)
    expect(root.stdout).toContain('Usage: quillet')
    expect(root.stdout).toContain('content')
    const scoped = await describeTree('help', 'content', 'put')
    expect(scoped.code).toBe(0)
    expect(scoped.stdout).toContain('Usage: quillet content put')
    expect(scoped.stdout).toContain('--file <path>')
  })
})
