import { describe, expect, it } from 'vitest'
import { AuthError } from '../src/api/errors.js'
import { run, type CommandGroup } from '../src/main.js'
import { fakeApi } from './helpers/fake-api.js'
import { fakeIo, stderrOf, stdoutOf } from './helpers/fake-io.js'

const env = {
  QUILLET_API_URL: 'https://cms.test',
  QUILLET_PROJECT: 'acme',
  QUILLET_ENV: 'main',
  QUILLET_MANAGEMENT_KEY: 'qk_1:qs_1',
}
const ping: CommandGroup = {
  register(program, ctx) {
    program
      .command('ping')
      .description('test')
      .action(async () => {
        const me = (await ctx.api().GET('/api/v1/auth/me')).data
        ctx.out.done(`hello ${me?.name}`, {
          name: me?.name,
          project: ctx.project(),
          env: ctx.env(),
        })
      })
    program.command('boom').action(() => {
      throw new AuthError('nope')
    })
    program.command('zap').action(async () => {
      await ctx.confirm('Zap it?')
      ctx.out.done('zapped')
    })
  },
}

describe('run', () => {
  it('parses, builds the context lazily, prints and returns 0', async () => {
    const io = fakeIo({
      env,
      fetch: fakeApi({ 'GET /api/v1/auth/me': () => [200, { id: '1', email: 'a@b', name: 'Ann' }] })
        .fetch,
    })
    expect(await run(['ping'], io, [ping])).toBe(0)
    expect(stdoutOf(io)).toBe('hello Ann\n')
    const j = fakeIo({ env, fetch: io.fetch })
    expect(await run(['ping', '--json'], j, [ping])).toBe(0)
    expect(JSON.parse(stdoutOf(j))).toEqual({ name: 'Ann', project: 'acme', env: 'main' })
    const before = fakeIo({ env, fetch: io.fetch })
    expect(await run(['--json', 'ping'], before, [ping])).toBe(0)
    expect(JSON.parse(stdoutOf(before))).toEqual({ name: 'Ann', project: 'acme', env: 'main' })
    const help = fakeIo({ env })
    expect(await run(['--help'], help, [ping])).toBe(0)
    expect(stdoutOf(help)).toContain('--verbose')
    // No groups handed in: the ones the package ships (src/commands/index.ts) are loaded.
    const shipped = fakeIo({ env })
    expect(await run(['--version'], shipped)).toBe(0)
    expect(stdoutOf(shipped)).toBe('0.1.0\n')
  })
  it('warns once when the credential would cross the network unencrypted', async () => {
    const { fetch } = fakeApi({ 'GET /api/v1/auth/me': () => [200, { name: 'Ann' }] })
    const plain = fakeIo({ env: { ...env, QUILLET_API_URL: 'http://cms.example.net' }, fetch })
    expect(await run(['ping'], plain, [ping])).toBe(0)
    expect(stderrOf(plain)).toMatch(/^http:\/\/cms\.example\.net is plain http/)
    expect(stderrOf(plain).split('\n').filter(Boolean)).toHaveLength(1)
    // This machine's own CMS is not across a network, and https is what is expected.
    for (const url of [
      'http://localhost:3000',
      'http://127.0.0.1:8080',
      'http://[::1]:3000',
      'https://cms.example.net',
    ]) {
      const quiet = fakeIo({ env: { ...env, QUILLET_API_URL: url }, fetch })
      expect(await run(['ping'], quiet, [ping])).toBe(0)
      expect(stderrOf(quiet), url).toBe('')
    }
  })

  it('maps errors to exit codes and stderr', async () => {
    const io = fakeIo({ env })
    expect(await run(['boom'], io, [ping])).toBe(4)
    expect(stderrOf(io)).toBe('nope\n')
    const u = fakeIo({ env })
    expect(await run(['nope'], u, [ping])).toBe(2)
    expect(stderrOf(u)).toContain("unknown command 'nope'")
    const uj = fakeIo({ env })
    expect(await run(['nope', '--json'], uj, [ping])).toBe(2)
    expect(JSON.parse(stderrOf(uj))).toEqual({
      error: 'usage',
      message: "unknown command 'nope'",
      fields: {},
    })
    expect(stdoutOf(uj)).toBe('')
    const noKey = fakeIo({ env: { ...env, QUILLET_MANAGEMENT_KEY: undefined } })
    expect(await run(['ping'], noKey, [ping])).toBe(4)
    expect(stderrOf(noKey)).toContain('quillet login for https://cms.test')
    const noProject = fakeIo({
      env: { QUILLET_API_URL: 'https://cms.test', QUILLET_MANAGEMENT_KEY: 'a:b' },
      fetch: fakeApi({ 'GET /api/v1/auth/me': () => [200, { name: 'x' }] }).fetch,
    })
    expect(await run(['ping'], noProject, [ping])).toBe(2)
  })
  it('confirm: --yes passes, a TTY asks, no TTY refuses', async () => {
    expect(await run(['zap', '--yes'], fakeIo({ env }), [ping])).toBe(0)
    const tty = fakeIo({ env, isTTY: true, confirms: [true] })
    expect(await run(['zap'], tty, [ping])).toBe(0)
    expect(tty.prompts).toEqual(['Zap it?'])
    // NO_COLOR, so the refusal can be compared as the sentence it is: on a TTY without
    // it the same line arrives in red, which test/output.test.ts checks on its own.
    const declined = fakeIo({ env: { ...env, NO_COLOR: '1' }, isTTY: true, confirms: [false] })
    expect(await run(['zap'], declined, [ping])).toBe(1)
    expect(stderrOf(declined)).toBe('Cancelled.\n')
    const headless = fakeIo({ env })
    expect(await run(['zap'], headless, [ping])).toBe(2)
    expect(stderrOf(headless)).toContain('--yes')
  })
  it('says so when a group reads the context while registering', async () => {
    const early: CommandGroup = {
      register(program, ctx) {
        program.command('early').description(ctx.project())
      },
    }
    await expect(run(['early'], fakeIo({ env }), [early])).rejects.toThrow(
      /only there while a command runs/,
    )
  })
  it('--verbose logs method, path and status to stderr and never a header', async () => {
    const io = fakeIo({
      env,
      fetch: fakeApi({ 'GET /api/v1/auth/me': () => [200, { name: 'x' }] }).fetch,
    })
    await run(['ping', '--verbose'], io, [ping])
    expect(stderrOf(io)).toContain('GET /api/v1/auth/me 200')
    expect(stderrOf(io)).not.toContain('qs_1')
  })
})
