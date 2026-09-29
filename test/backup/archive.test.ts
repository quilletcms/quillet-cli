import {
  existsSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { CliError } from '../../src/api/errors.js'
import {
  MANIFEST,
  documentPath,
  openReader,
  openWriter,
  scratchDirectories,
  type Manifest,
} from '../../src/backup/archive.js'

const temp = () => mkdtempSync(join(tmpdir(), 'quillet-archive-'))

const manifest: Manifest = {
  format: 1,
  cli: '0.1.0',
  apiUrl: 'https://cms.test',
  project: 'acme',
  createdAt: '2026-09-18T12:00:00.000Z',
  counts: { environments: 1, documents: 2, versions: 3, assets: 1, bytes: 4 },
  skipped: [{ what: 'keys', reason: 'This needs the owner role.' }],
}

const bytes = new Uint8Array([1, 2, 3, 4])

/** The same three files through either writer, so the two kinds stay one format. */
async function write(out: string, kind: 'dir' | 'tgz'): Promise<string> {
  const writer = openWriter(out, kind)
  await writer.file('project.json', JSON.stringify({ slug: 'acme' }))
  await writer.file(documentPath('main', 'docs/intro', 'en-US'), JSON.stringify({ published: 4 }))
  await writer.file('assets/a1', bytes)
  return writer.finish(manifest)
}

describe('archive', () => {
  it('names a document by its environment, key and locale', () => {
    expect(documentPath('main', 'docs/intro', 'en-US')).toBe(
      'envs/main/documents/docs/intro.en-US.json',
    )
  })

  it('writes a directory and reads it back', async () => {
    const out = join(temp(), 'backup')
    expect(await write(out, 'dir')).toBe(out)
    const reader = await openReader(out)
    expect(await reader.manifest()).toEqual(manifest)
    expect(await reader.json('project.json')).toEqual({ slug: 'acme' })
    expect(await reader.json(documentPath('main', 'docs/intro', 'en-US'))).toEqual({ published: 4 })
    expect(await reader.bytes('assets/a1')).toEqual(bytes)
  })

  it('packs a .tgz and reads it back', async () => {
    const out = join(temp(), 'backup.tgz')
    expect(await write(out, 'tgz')).toBe(out)
    const reader = await openReader(out)
    expect(await reader.manifest()).toEqual(manifest)
    expect(await reader.json('project.json')).toEqual({ slug: 'acme' })
    expect(await reader.json(documentPath('main', 'docs/intro', 'en-US'))).toEqual({ published: 4 })
    expect(await reader.bytes('assets/a1')).toEqual(bytes)
  })

  it('lists a prefix, sorted, through either kind', async () => {
    for (const kind of ['dir', 'tgz'] as const) {
      const out = join(temp(), kind === 'dir' ? 'backup' : 'backup.tgz')
      const writer = openWriter(out, kind)
      await writer.file('assets/b2', bytes)
      await writer.file('assets/index.json', '[]')
      await writer.file('assets/a1', bytes)
      await writer.file('project.json', '{}')
      await writer.finish(manifest)
      const reader = await openReader(out)
      expect(await reader.list('assets/')).toEqual(['assets/a1', 'assets/b2', 'assets/index.json'])
      expect(await reader.list('envs/')).toEqual([])
    }
  })

  it('leaves no unpacked copy behind: staging goes on finish, the extraction on close', async () => {
    const held = () => new Set(scratchDirectories())
    const out = join(temp(), 'backup.tgz')

    const before = held()
    const writer = openWriter(out, 'tgz')
    await writer.file('project.json', '{}')
    const [staging] = scratchDirectories().filter((dir) => !before.has(dir))
    expect(existsSync(staging)).toBe(true)
    await writer.finish(manifest)
    expect(existsSync(staging)).toBe(false)
    expect(scratchDirectories()).not.toContain(staging)

    const opened = held()
    const reader = await openReader(out)
    const [unpacked] = scratchDirectories().filter((dir) => !opened.has(dir))
    expect(existsSync(join(unpacked, MANIFEST))).toBe(true)
    await reader.close()
    expect(existsSync(unpacked)).toBe(false)
    // Twice is allowed: a command closes in a `finally`.
    await reader.close()
  })

  it('a directory archive makes no scratch copy and close removes nothing', async () => {
    const dir = join(temp(), 'backup')
    await write(dir, 'dir')
    const before = new Set(scratchDirectories())
    const reader = await openReader(dir)
    expect(scratchDirectories().filter((d) => !before.has(d))).toEqual([])
    await reader.close()
    expect(existsSync(join(dir, MANIFEST))).toBe(true)
    expect(await reader.json('project.json')).toEqual({ slug: 'acme' })
  })

  it('replaces an older directory backup rather than layering over it', async () => {
    const out = join(temp(), 'backup')
    const held = new Set(scratchDirectories())
    await write(out, 'dir')
    // A second, smaller backup to the same place: nothing from the first may survive.
    const writer = openWriter(out, 'dir')
    await writer.file('project.json', '{"slug":"acme"}')
    await writer.finish({ ...manifest, counts: { ...manifest.counts, documents: 0, assets: 0 } })
    const reader = await openReader(out)
    expect(await reader.list('envs/')).toEqual([])
    expect(await reader.list('assets/')).toEqual([])
    expect((await reader.manifest()).counts.documents).toBe(0)
    // Nothing beside it: neither the tree it was built in nor the one it replaced.
    expect(readdirSync(dirname(out))).toEqual(['backup'])
    // The partial directory is renamed, not removed, so it must stop being tracked.
    expect(scratchDirectories().filter((d) => !held.has(d))).toEqual([])
  })

  it('refuses a directory archive entry that is a link to something outside it', async () => {
    const outside = temp()
    writeFileSync(join(outside, 'secret'), 'LOCAL_SECRET_CANARY')
    const out = join(temp(), 'backup')
    await write(out, 'dir')
    // A valid asset id, pointing at a file on this machine: the lexical check passes,
    // and a restore would read it and upload it to the target CMS.
    const id = 'bcdefghijklmnopqrstuvwxyz2'
    symlinkSync(join(outside, 'secret'), join(out, 'assets', id))
    const reader = await openReader(out)
    await expect(reader.bytes(`assets/${id}`)).rejects.toThrow(/points outside it/)
    await expect(reader.json(`assets/${id}`)).rejects.toThrow(/points outside it/)
    expect(await reader.list('assets/')).toEqual(['assets/a1'])
    // A regular file is still read, through the same resolution.
    expect(await reader.bytes('assets/a1')).toEqual(bytes)
  })

  it('refuses a directory archive entry that is a hard link to a file outside it', async () => {
    const outside = temp()
    const secret = join(outside, 'secret')
    writeFileSync(secret, 'LOCAL_SECRET_CANARY')
    const out = join(temp(), 'backup')
    await write(out, 'dir')
    // A hard link has no target to resolve: realpath answers a path inside the archive,
    // and only the link count says the file is somebody else's as well.
    const id = 'bcdefghijklmnopqrstuvwxyz2'
    linkSync(secret, join(out, 'assets', id))
    const reader = await openReader(out)
    await expect(reader.bytes(`assets/${id}`)).rejects.toThrow(/hard link/)
    await expect(reader.json(`assets/${id}`)).rejects.toThrow(/hard link/)
    // The listing agrees with the read: neither offers it.
    expect(await reader.list('assets/')).toEqual(['assets/a1'])
    expect(await reader.bytes('assets/a1')).toEqual(bytes)
  })

  it('refuses a path that climbs out of the archive, through either kind', async () => {
    for (const kind of ['dir', 'tgz'] as const) {
      const out = join(temp(), kind === 'dir' ? 'backup' : 'backup.tgz')
      await write(out, kind)
      const reader = await openReader(out)
      for (const path of [
        '../secret.json',
        'assets/../../secret.json',
        '/etc/passwd',
        'assets/./a1',
        'assets//a1',
        '..\\secret.json',
      ]) {
        await expect(reader.json(path)).rejects.toThrow(CliError)
        await expect(reader.bytes(path)).rejects.toThrow(/is not a path in it/)
      }
      // The refusal is about the path, not about the file being missing.
      await expect(reader.bytes('assets/nothing')).rejects.toThrow(/holds no assets\/nothing/)
      await reader.close()
    }
  })

  it('refuses a directory that holds no manifest, and a format it cannot read', async () => {
    await expect(openReader(temp())).rejects.toThrow(/holds no manifest\.json/)
    const next = join(temp(), 'next')
    await openWriter(next, 'dir').finish({ ...manifest, format: 2 as unknown as 1 })
    await expect(openReader(next)).rejects.toThrow(/format 2 archive; this CLI reads format 1/)
  })

  it('refuses a path that is neither a directory nor a gzipped tar', async () => {
    const file = join(temp(), 'notes.txt')
    writeFileSync(file, 'hello')
    await expect(openReader(file)).rejects.toThrow(CliError)
    await expect(openReader(file)).rejects.toThrow(/neither/)
    await expect(openReader(join(temp(), 'gone.tgz'))).rejects.toThrow(CliError)
  })
})

describe('the writer', () => {
  it('refuses a path that climbs out of the archive, whatever the server named', async () => {
    const out = join(temp(), 'backup')
    const writer = openWriter(out, 'dir')
    // An environment, key or locale the server answered with becomes part of the path.
    await expect(
      writer.file(documentPath('main', 'docs/intro', 'en-US/../../../../pwned'), '{}'),
    ).rejects.toThrow(CliError)
    await expect(writer.file(documentPath('..', 'x', 'en-US'), '{}')).rejects.toThrow(CliError)
    expect(existsSync(join(dirname(out), 'pwned.json'))).toBe(false)
    for (const dir of scratchDirectories()) rmSync(dir, { recursive: true, force: true })
  })

  it('keeps the older .tgz when a pack fails, and leaves nothing half-written beside it', async () => {
    const out = join(temp(), 'backup.tgz')
    writeFileSync(out, 'OLDER BACKUP')
    const before = new Set(scratchDirectories())
    const writer = openWriter(out, 'tgz')
    await writer.file('project.json', '{}')
    // The staged file vanishes before the pack: tar fails on a path it was told to add.
    const [staging] = scratchDirectories().filter((dir) => !before.has(dir))
    rmSync(join(staging, 'project.json'))
    await expect(writer.finish(manifest)).rejects.toThrow()
    expect(readFileSync(out, 'utf8')).toBe('OLDER BACKUP')
    expect(readdirSync(dirname(out))).toEqual(['backup.tgz'])
  })

  it('writes a backup only its owner can read, through either kind', async () => {
    // A backup holds drafts and private files: not for every account on the machine.
    const tgz = join(temp(), 'backup.tgz')
    await write(tgz, 'tgz')
    expect(statSync(tgz).mode & 0o777).toBe(0o600)
    const dir = join(temp(), 'backup')
    await write(dir, 'dir')
    expect(statSync(dir).mode & 0o777).toBe(0o700)
  })
})

describe('an interrupted run', () => {
  it('removes every scratch copy on SIGINT and SIGTERM, then leaves by the same signal', async () => {
    for (const signal of ['SIGINT', 'SIGTERM'] as const) {
      const before = new Set(scratchDirectories())
      const writer = openWriter(join(temp(), 'backup.tgz'), 'tgz')
      await writer.file('project.json', '{}')
      const [staging] = scratchDirectories().filter((dir) => !before.has(dir))
      expect(existsSync(staging)).toBe(true)
      // The process is not really signalled here: what matters is that the copy goes
      // first and that the signal is then raised again for the default to end the run.
      const kill = vi.spyOn(process, 'kill').mockImplementation(() => true)
      try {
        // As Node delivers one: the listener is handed the signal's own name.
        process.emit(signal, signal)
        expect(existsSync(staging)).toBe(false)
        expect(kill).toHaveBeenCalledWith(process.pid, signal)
      } finally {
        kill.mockRestore()
      }
    }
  })
})
