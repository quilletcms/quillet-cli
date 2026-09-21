import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { openReader } from '../../src/backup/archive.js'
import { backup } from '../../src/commands/backup.js'
import { run } from '../../src/main.js'
import { fakeIo, stderrOf, stdoutOf } from '../helpers/fake-io.js'
import { AS1, backupFake, keyMe, targetFake, writeMarkdownArchive } from '../backup/fixtures.js'

const source = {
  QUILLET_API_URL: 'https://cms.test',
  QUILLET_PROJECT: 'acme',
  QUILLET_ENV: 'main',
  QUILLET_MANAGEMENT_KEY: 'qk_1:qs_1',
}
const into = { ...source, QUILLET_PROJECT: 'target' }

/** The default name `backup` gives an archive, from the fake clock. */
const DEFAULT_OUT = 'quillet-acme-20260918-120000.tgz'

const backingUp = (over: Parameters<typeof fakeIo>[0] = {}) =>
  fakeIo({ env: source, fetch: backupFake().fetch, ...over })

/** An archive on disk, made the way the command makes one. */
async function archiveFile(): Promise<string> {
  const io = backingUp()
  expect(await run(['backup', '--quiet'], io, [backup])).toBe(0)
  return join(io.cwd, DEFAULT_OUT)
}

describe('quillet backup', () => {
  it('writes a .tgz named for the project and the hour, and says what it holds', async () => {
    const io = backingUp()
    expect(await run(['backup'], io, [backup])).toBe(0)
    const out = join(io.cwd, DEFAULT_OUT)
    expect(existsSync(out)).toBe(true)
    expect(stdoutOf(io)).toBe(
      `Backed up acme to ${out}: 2 environments, 12 documents, 24 versions, 2 assets (29 bytes).\n`,
    )
    // Progress and the warning are on stderr, so stdout stays the summary alone.
    expect(stderrOf(io)).toContain('main: 6 documents, 12 versions')
    expect(stderrOf(io)).toContain('Skipped: keys (')
    expect(stderrOf(io)).toContain('members (')
    const reader = await openReader(out)
    expect((await reader.manifest()).project).toBe('acme')
  })

  it('--json prints the manifest and its path, and nothing else', async () => {
    const io = backingUp()
    expect(await run(['backup', '--json'], io, [backup])).toBe(0)
    const answer = JSON.parse(stdoutOf(io))
    expect(answer.path).toBe(join(io.cwd, DEFAULT_OUT))
    expect(answer.format).toBe(1)
    expect(answer.counts).toEqual({
      environments: 2,
      documents: 12,
      versions: 24,
      assets: 2,
      bytes: 29,
    })
    expect(answer.skipped.map((s: { what: string }) => s.what)).toEqual(['keys', 'members'])
  })

  it('--dir writes a directory, and --out names it', async () => {
    const io = backingUp()
    const out = join(io.cwd, 'nightly')
    expect(await run(['backup', '--dir', '--out', out], io, [backup])).toBe(0)
    expect(existsSync(join(out, 'manifest.json'))).toBe(true)
    expect(stdoutOf(io)).toContain(`Backed up acme to ${out}`)
    // Without --out, --dir drops the .tgz from the default name.
    const plain = backingUp()
    expect(await run(['backup', '--dir'], plain, [backup])).toBe(0)
    expect(existsSync(join(plain.cwd, 'quillet-acme-20260918-120000', 'manifest.json'))).toBe(true)
  })

  it('refuses to overwrite what is already there without --yes', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'quillet-backup-cwd-'))
    writeFileSync(join(cwd, DEFAULT_OUT), 'not a backup')
    const io = backingUp({ cwd })
    expect(await run(['backup'], io, [backup])).toBe(2)
    expect(stderrOf(io)).toContain('--yes')
    const yes = backingUp({ cwd })
    expect(await run(['backup', '--yes'], yes, [backup])).toBe(0)
    expect((await (await openReader(join(cwd, DEFAULT_OUT))).manifest()).format).toBe(1)
  })

  it('--envs walks only those environments and --no-assets leaves the bytes out', async () => {
    const io = backingUp()
    expect(await run(['backup', '--envs', 'staging', '--no-assets', '--json'], io, [backup])).toBe(
      0,
    )
    const answer = JSON.parse(stdoutOf(io))
    expect(answer.counts).toMatchObject({ environments: 1, documents: 6, assets: 2, bytes: 0 })
    const reader = await openReader(answer.path)
    expect(await reader.list('assets/')).toEqual(['assets/index.json'])
    expect(await reader.list('envs/main/')).toEqual([])
  })

  it('names an environment the project does not have, and exits 2', async () => {
    const io = backingUp()
    expect(await run(['backup', '--envs', 'main,nope'], io, [backup])).toBe(2)
    expect(stderrOf(io)).toContain('has no environment nope — it has main, staging')
  })
})

describe('quillet restore --as-drafts', () => {
  it('--dry-run prints the plan and the lossy sentence and writes nothing', async () => {
    const archive = await archiveFile()
    const fake = targetFake()
    const io = fakeIo({ env: into, fetch: fake.fetch })
    expect(
      await run(['restore', archive, '--as-drafts', '--dry-run', '--publish'], io, [backup]),
    ).toBe(0)
    expect(stdoutOf(io)).toBe(
      '1 assets to upload, 1 to reuse; 6 documents to create or update; publish 2\n' +
        'Version history and timestamps are not restored by this command, and every file ' +
        "is given a new asset id; the asset URLs in Markdown bodies are rewritten to those ids and to this project's slug.\n",
    )
    expect(fake.calls.every((c) => c.method === 'GET')).toBe(true)
    expect(io.prompts).toEqual([])
  })

  it('asks before it writes, then restores and prints the counts', async () => {
    const archive = await archiveFile()
    const fake = targetFake()
    const io = fakeIo({ env: into, fetch: fake.fetch, isTTY: true, confirms: [true] })
    expect(await run(['restore', archive, '--as-drafts', '--publish'], io, [backup])).toBe(0)
    expect(io.prompts).toEqual(['Restore into target/main?'])
    expect(stdoutOf(io)).toContain(
      'Restored into target/main: 4 created, 2 updated, 0 unchanged, 1 asset uploaded, 1 reused, 2 published.',
    )
    expect(fake.calls.some((c) => c.path.endsWith('/publish'))).toBe(true)
  })

  it('without a terminal and without --yes it refuses', async () => {
    const archive = await archiveFile()
    const fake = targetFake()
    const io = fakeIo({ env: into, fetch: fake.fetch })
    expect(await run(['restore', archive, '--as-drafts'], io, [backup])).toBe(2)
    expect(stderrOf(io)).toContain('--yes')
    expect(fake.calls.every((c) => c.method === 'GET')).toBe(true)
  })

  it('--json prints the counts and nothing else', async () => {
    const archive = await archiveFile()
    const io = fakeIo({ env: into, fetch: targetFake().fetch })
    expect(await run(['restore', archive, '--as-drafts', '--json', '--yes'], io, [backup])).toBe(0)
    expect(JSON.parse(stdoutOf(io))).toEqual({
      uploaded: 1,
      reused: 1,
      created: 4,
      updated: 2,
      unchanged: 0,
      published: 0,
      unresolved: 0,
    })
  })

  it('says how many asset URLs it could not rewrite, and only when there are any', async () => {
    const plain = fakeIo({ env: into, fetch: targetFake().fetch })
    const held = writeMarkdownArchive({ body: `![one](/d/v1/acme/assets/${AS1})` })
    expect(await run(['restore', held, '--as-drafts', '--yes'], plain, [backup])).toBe(0)
    expect(stdoutOf(plain)).not.toContain('could not be rewritten')

    const io = fakeIo({ env: into, fetch: targetFake().fetch })
    const missing = writeMarkdownArchive()
    expect(await run(['restore', missing, '--as-drafts', '--yes'], io, [backup])).toBe(0)
    expect(stdoutOf(io)).toContain('1 asset reference could not be rewritten.')
  })

  it('--json --dry-run prints the plan', async () => {
    const archive = await archiveFile()
    const io = fakeIo({ env: into, fetch: targetFake().fetch })
    expect(
      await run(['restore', archive, '--as-drafts', '--json', '--dry-run'], io, [backup]),
    ).toBe(0)
    const plan = JSON.parse(stdoutOf(io))
    expect(plan.folders).toEqual(['media/photos'])
    expect(plan.assets).toHaveLength(2)
    expect(plan.documents).toHaveLength(6)
  })

  it('refuses a key bound to another environment before it plans anything', async () => {
    const archive = await archiveFile()
    const fake = targetFake({ me: keyMe('staging') })
    const io = fakeIo({ env: into, fetch: fake.fetch })
    expect(await run(['restore', archive, '--as-drafts', '--yes'], io, [backup])).toBe(4)
    expect(stderrOf(io)).toBe(
      'This key is bound to staging; restoring into main needs a project-wide cli key ' +
        'or a personal token.\n',
    )
    // The plan reads the project; the refusal comes before even that.
    expect(fake.calls.map((call) => call.path)).toEqual(['/api/v1/auth/me'])
  })

  it('lets a key bound to the target environment through', async () => {
    const archive = await archiveFile()
    const io = fakeIo({ env: into, fetch: targetFake({ me: keyMe('main') }).fetch })
    expect(await run(['restore', archive, '--as-drafts', '--yes'], io, [backup])).toBe(0)
    expect(stdoutOf(io)).toContain('Restored into target/main:')
  })

  it('refuses a path that is not an archive', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'quillet-not-'))
    mkdirSync(join(dir, 'empty'))
    const io = fakeIo({ env: into, fetch: targetFake().fetch })
    expect(await run(['restore', join(dir, 'empty'), '--as-drafts', '--yes'], io, [backup])).toBe(1)
    expect(stderrOf(io)).toContain('manifest.json')
  })
})
