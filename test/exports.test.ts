import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { groups } from '../src/commands/index.js'
import { run } from '../src/main.js'
import { fakeIo, stdoutOf } from './helpers/fake-io.js'

/** The first command each group in `src/commands/index.ts` registers, in order. */
const FIRST = [
  'login',
  'projects',
  'envs',
  'content',
  'publish',
  'schemas',
  'types',
  'assets',
  'folders',
  'init',
  'backup',
]

describe('the shipped command tree', () => {
  it('registers every group, and help reads in registration order', async () => {
    const io = fakeIo()
    expect(await run(['--help'], io)).toBe(0)
    const help = stdoutOf(io)
    let at = -1
    for (const name of FIRST) {
      const found = help.indexOf(`\n  ${name}`)
      expect(found, `${name} is missing from --help`).toBeGreaterThan(-1)
      expect(found, `${name} is out of order in --help`).toBeGreaterThan(at)
      at = found
    }
    expect(groups).toHaveLength(FIRST.length)
    // Administration is the dashboard's: this tool is handed a project and works
    // on what is inside it.
    for (const gone of ['keys', 'members']) expect(help).not.toContain(`\n  ${gone}`)
  })

  it('answers --version with the version the package was built from', async () => {
    const io = fakeIo()
    expect(await run(['--version'], io)).toBe(0)
    expect(stdoutOf(io)).toBe(`${io.version}\n`)
  })

  it('names the built bin that package.json publishes', () => {
    const bin = JSON.parse(
      // The file every published install links `quillet` to. No leading `./`: npm 11 treats
      // that form as invalid at publish time and drops the bin from the published manifest.
      readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8'),
    ) as { bin: Record<string, string> }
    expect(bin.bin.quillet).toBe('dist/cli.js')
    expect(existsSync(join(import.meta.dirname, '..', 'src', 'cli.ts'))).toBe(true)
  })
})
