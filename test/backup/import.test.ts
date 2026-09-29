import { describe, expect, it } from 'vitest'
import { createApi } from '../../src/api/client.js'
import type { ArchiveReader } from '../../src/backup/archive.js'
import { abort, commit, stage, state, uploadNeeded } from '../../src/backup/import.js'
import { NO_IMPORT_ROUTE, backup } from '../../src/commands/backup.js'
import { run } from '../../src/main.js'
import { fakeIo, stderrOf, stdoutOf } from '../helpers/fake-io.js'
import { AS1, AS2, ASSET_BYTES, backupArchive, backupFake, importFake, keyMe } from './fixtures.js'

const apiOver = (fetch: typeof globalThis.fetch) =>
  createApi({
    apiUrl: 'https://cms.test',
    credential: { keyId: 'qk_1', secret: 'qs_1' },
    fetch,
    version: '0.1.0',
    sleep: async () => {},
  })

/** The environment of the CLI itself: the archive goes into `target`. */
const into = {
  QUILLET_API_URL: 'https://cms.test',
  QUILLET_PROJECT: 'target',
  QUILLET_ENV: 'main',
  QUILLET_MANAGEMENT_KEY: 'qk_1:qs_1',
}

/** An archive of `acme` on disk, made the way `backup` makes one. */
async function archiveFile(): Promise<string> {
  const io = fakeIo({
    env: { ...into, QUILLET_PROJECT: 'acme' },
    fetch: backupFake().fetch,
  })
  expect(await run(['backup', '--quiet'], io, [backup])).toBe(0)
  return `${io.cwd}/quillet-acme-20260918-120000.tgz`
}

describe('stage', () => {
  it('sends one gzipped body that inflates to the archive minus its bytes', async () => {
    const reader = await backupArchive()
    const fake = importFake()
    const staged = await stage(apiOver(fake.fetch), 'target', reader, { env: 'main' })

    expect(fake.store.encoding).toBe('gzip')
    const sent = fake.store.staged
    expect(sent?.manifest.format).toBe(1)
    expect(sent?.environments).toEqual([{ key: 'main' }, { key: 'staging' }])
    expect(sent?.folders).toEqual([
      { id: 'f1', name: 'media', parentId: null },
      { id: 'f2', name: 'photos', parentId: 'f1' },
    ])
    expect(sent?.assets.map((asset) => asset.id)).toEqual([AS1, AS2])
    // One environment, under the key of the environment it will be written into.
    expect(Object.keys(sent?.documents ?? {})).toEqual(['main'])
    expect(sent?.documents.main).toHaveLength(6)
    expect(sent?.documents.main[0].versions).toHaveLength(2)
    expect(staged.environments).toEqual([{ from: 'main', into: 'main', documents: 6 }])
    expect(staged.staged.assets).toEqual({ needed: [AS1, AS2], reused: [] })
  })

  it('files the archive’s default environment under a target of another name', async () => {
    const reader = await backupArchive()
    const fake = importFake()
    const staged = await stage(apiOver(fake.fetch), 'target', reader, { env: 'preview' })
    expect(Object.keys(fake.store.staged?.documents ?? {})).toEqual(['preview'])
    expect(staged.environments).toEqual([{ from: 'main', into: 'preview', documents: 6 }])
  })

  it('reads the archived documents a few at a time, not every file at once', async () => {
    const archive = await backupArchive()
    // Every read is held a tick, so reads started together overlap and are counted.
    let open = 0
    let most = 0
    const reader: ArchiveReader = {
      ...archive,
      json: async <T>(path: string): Promise<T> => {
        open++
        most = Math.max(most, open)
        await new Promise((tick) => setTimeout(tick, 1))
        try {
          return await archive.json<T>(path)
        } finally {
          open--
        }
      },
    }
    const fake = importFake()
    await stage(apiOver(fake.fetch), 'target', reader)
    expect(fake.store.staged?.documents.main).toHaveLength(6)
    // A restore of ten thousand documents opened ten thousand files together and ran
    // out of descriptors (EMFILE); the bound is what the rest of the restore uses.
    expect(most).toBeLessThanOrEqual(4)
  })

  it('without a target it stages every environment under its own key', async () => {
    const reader = await backupArchive()
    const fake = importFake()
    const staged = await stage(apiOver(fake.fetch), 'target', reader)
    expect(Object.keys(fake.store.staged?.documents ?? {})).toEqual(['main', 'staging'])
    expect(staged.environments.map((e) => e.into)).toEqual(['main', 'staging'])
  })
})

describe('uploadNeeded', () => {
  it('sends the missing bytes with a content-length and skips the ones held', async () => {
    const reader = await backupArchive()
    const fake = importFake({ reused: [AS1] })
    const api = apiOver(fake.fetch)
    const staged = await stage(api, 'target', reader, { env: 'main' })
    expect(staged.staged.assets).toEqual({ needed: [AS2], reused: [AS1] })

    const lines: string[] = []
    const sent = await uploadNeeded(api, 'target', staged.staged.id, reader, {
      progress: (line) => lines.push(line),
    })
    expect(sent).toEqual({ sent: 1, skipped: 0 })
    expect(lines).toEqual([`uploaded ${AS2} (1/1)`])
    const put = fake.calls.find((call) => call.method === 'PUT')
    expect(put?.path).toBe(`/api/v1/projects/target/import/im1/assets/${AS2}`)
    expect(put?.headers.get('content-length')).toBe(String(ASSET_BYTES[AS2].length))
    expect(put?.headers.get('content-type')).toBe('application/octet-stream')
    expect(fake.store.sizes.get(AS2)).toBe(ASSET_BYTES[AS2].length)
  })

  it('reads the import’s state first, so a resumed upload sends nothing twice', async () => {
    const reader = await backupArchive()
    const fake = importFake({ received: [AS1, AS2] })
    const api = apiOver(fake.fetch)
    const staged = await stage(api, 'target', reader, { env: 'main' })
    expect(await uploadNeeded(api, 'target', staged.staged.id, reader)).toEqual({
      sent: 0,
      skipped: 2,
    })
    expect(fake.calls.some((call) => call.method === 'PUT')).toBe(false)
    const now = await state(api, 'target', staged.staged.id)
    expect(now.assets.missing).toEqual([])
  })
})

describe('commit and abort', () => {
  it('answers 200 with the counts, and 207 with what was rolled back', async () => {
    const reader = await backupArchive()
    const good = importFake()
    const api = apiOver(good.fetch)
    const staged = await stage(api, 'target', reader)
    await uploadNeeded(api, 'target', staged.staged.id, reader)
    const done = await commit(api, 'target', staged.staged.id)
    expect(done.status).toBe(200)
    expect(done.view.committed).toEqual(['main', 'staging'])
    expect(done.view.counts).toEqual({ documents: 12, versions: 24, assets: 2, published: 4 })

    const bad = importFake({ failed: ['staging'] })
    const other = apiOver(bad.fetch)
    const again = await stage(other, 'target', reader)
    await uploadNeeded(other, 'target', again.staged.id, reader)
    const partial = await commit(other, 'target', again.staged.id)
    expect(partial.status).toBe(207)
    expect(partial.view.failed).toEqual([
      { env: 'staging', error: 'The transaction was rolled back.' },
    ])
  })

  it('abort deletes the staged import', async () => {
    const reader = await backupArchive()
    const fake = importFake()
    const api = apiOver(fake.fetch)
    const staged = await stage(api, 'target', reader, { env: 'main' })
    await abort(api, 'target', staged.staged.id)
    expect(fake.store.aborted).toBe(true)
  })
})

describe('quillet restore, through the import route', () => {
  it('stages, uploads, commits and prints what was written', async () => {
    const archive = await archiveFile()
    const fake = importFake({ reused: [AS1] })
    const io = fakeIo({ env: into, fetch: fake.fetch, isTTY: true, confirms: [true] })
    expect(await run(['restore', archive, '--env', 'main'], io, [backup])).toBe(0)
    expect(io.prompts).toEqual(['Restore into target: main?'])
    expect(stdoutOf(io)).toContain('1 asset to upload, 1 already held; main → main (6 documents)')
    expect(stdoutOf(io)).toContain(
      'Restored into target/main: 6 documents, 12 versions, 1 asset written, 1 file uploaded, 2 published.',
    )
    expect(fake.store.committed).toEqual(['main'])
    expect(fake.store.aborted).toBe(false)
  })

  it('--dry-run prints the plan, writes nothing and aborts the staged import', async () => {
    const archive = await archiveFile()
    const fake = importFake()
    const io = fakeIo({ env: into, fetch: fake.fetch })
    expect(await run(['restore', archive, '--env', 'main', '--dry-run'], io, [backup])).toBe(0)
    expect(stdoutOf(io)).toBe('2 assets to upload, 0 already held; main → main (6 documents)\n')
    expect(fake.store.aborted).toBe(true)
    expect(fake.store.commits).toBe(0)
    expect(io.prompts).toEqual([])
  })

  it('--json --dry-run is one document and nothing else', async () => {
    const archive = await archiveFile()
    const fake = importFake({ reused: [AS1] })
    const io = fakeIo({ env: into, fetch: fake.fetch })
    expect(
      await run(['restore', archive, '--env', 'main', '--dry-run', '--json'], io, [backup]),
    ).toBe(0)
    expect(JSON.parse(stdoutOf(io))).toEqual({
      id: 'im1',
      expiresAt: '2026-09-18T13:00:00.000Z',
      assets: { needed: [AS2], reused: [AS1] },
      environments: [{ from: 'main', into: 'main', documents: 6 }],
    })
    expect(fake.store.aborted).toBe(true)
  })

  it('a 207 names what was rolled back and exits 3', async () => {
    const archive = await archiveFile()
    const fake = importFake({ failed: ['main'] })
    const io = fakeIo({ env: into, fetch: fake.fetch })
    expect(await run(['restore', archive, '--yes'], io, [backup])).toBe(3)
    expect(stderrOf(io)).toContain(
      'Some environments were not written: main (The transaction was rolled back.)',
    )
  })

  it('prints every warning the schemas now in force raise', async () => {
    const archive = await archiveFile()
    const fake = importFake({
      warnings: [
        {
          env: 'main',
          key: 'docs/intro',
          locale: 'en-US',
          errors: { 'content.title': 'Required.' },
        },
      ],
    })
    const io = fakeIo({ env: into, fetch: fake.fetch })
    expect(await run(['restore', archive, '--yes'], io, [backup])).toBe(0)
    expect(stderrOf(io)).toContain('main docs/intro (en-US) content.title: Required.')
  })

  it('says so and stops on a CMS with no import route, unless --as-drafts', async () => {
    const archive = await archiveFile()
    const fake = importFake({ noRoute: true })
    const io = fakeIo({ env: into, fetch: fake.fetch })
    expect(await run(['restore', archive, '--yes'], io, [backup])).toBe(1)
    expect(stderrOf(io)).toContain(NO_IMPORT_ROUTE)
    // The stage call is the probe: a 404 from it is the answer, and there is no second request.
    expect(fake.calls.filter((call) => call.path.includes('/import'))).toHaveLength(1)
    // The lossy path never asks about the route at all.
    const { targetFake } = await import('./fixtures.js')
    const lossy = fakeIo({ env: into, fetch: targetFake().fetch })
    expect(await run(['restore', archive, '--as-drafts', '--yes'], lossy, [backup])).toBe(0)
    expect(stdoutOf(lossy)).toContain('Restored into target/main:')
  })

  it('refuses a key bound to another environment before it stages anything', async () => {
    const archive = await archiveFile()
    const fake = importFake({ me: keyMe('staging') })
    const io = fakeIo({ env: into, fetch: fake.fetch })
    expect(await run(['restore', archive, '--env', 'main', '--yes'], io, [backup])).toBe(4)
    expect(stderrOf(io)).toBe(
      'This key is bound to staging; restoring into main needs a project-wide cli key ' +
        'or a personal token.\n',
    )
    // Nothing was staged: the refusal comes before the archive is sent.
    expect(fake.calls.some((call) => call.path.includes('/import'))).toBe(false)
  })

  it('lets a key bound to the target, an unbound key and a person through', async () => {
    const archive = await archiveFile()
    for (const me of [keyMe('main'), keyMe(null), undefined]) {
      const fake = importFake({ me })
      const io = fakeIo({ env: into, fetch: fake.fetch })
      expect(await run(['restore', archive, '--env', 'main', '--yes'], io, [backup])).toBe(0)
      expect(fake.store.committed).toEqual(['main'])
    }
  })

  it('refuses --publish without --as-drafts', async () => {
    const archive = await archiveFile()
    const io = fakeIo({ env: into, fetch: importFake().fetch })
    expect(await run(['restore', archive, '--publish', '--yes'], io, [backup])).toBe(2)
    expect(stderrOf(io)).toContain('--publish is only for --as-drafts')
  })

  it('with no --env it restores every archived environment into its own', async () => {
    const archive = await archiveFile()
    const fake = importFake()
    // `QUILLET_ENV` names the environment the rest of the CLI works in and says
    // nothing about a restore: only the flag narrows one.
    const io = fakeIo({ env: into, fetch: fake.fetch })
    expect(await run(['restore', archive, '--yes'], io, [backup])).toBe(0)
    expect(fake.store.committed).toEqual(['main', 'staging'])
  })

  it('names the environments the target project has not got, and exits 2 before staging', async () => {
    const archive = await archiveFile()
    const fake = importFake({ environments: ['main'] })
    const io = fakeIo({ env: into, fetch: fake.fetch })
    expect(await run(['restore', archive, '--yes'], io, [backup])).toBe(2)
    expect(stderrOf(io)).toContain('target has no environment staging — it has main')
    expect(fake.store.staged).toBe(null)
  })
})
