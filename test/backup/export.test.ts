import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createApi } from '../../src/api/client.js'
import { CliError, UsageError } from '../../src/api/errors.js'
import {
  documentPath,
  openReader,
  openWriter,
  type ArchivedDocument,
  type AssetView,
} from '../../src/backup/archive.js'
import { exportProject, pool, type ExportOptions } from '../../src/backup/export.js'
import { fakeIo } from '../helpers/fake-io.js'
import {
  AS1,
  AS2,
  ASSETS,
  ASSET_BYTES,
  COMPONENT,
  EMPTY_INDEX,
  ENVIRONMENTS,
  FOLDERS,
  INDEX,
  LISTED,
  LOCALES,
  PROJECT,
  ROOT_INDEX,
  backupFake,
  bodyOf,
  documentView,
} from './fixtures.js'

const temp = () => join(mkdtempSync(join(tmpdir(), 'quillet-export-')), 'backup')

const options = (over: Partial<ExportOptions> = {}): ExportOptions => ({
  assets: true,
  concurrency: 4,
  ...over,
})

async function walk(fake: ReturnType<typeof backupFake>, over: Partial<ExportOptions> = {}) {
  const io = fakeIo({ fetch: fake.fetch })
  const api = createApi({
    apiUrl: 'https://cms.test',
    credential: { keyId: 'k', secret: 's' },
    fetch: fake.fetch,
    version: '0.1.0',
  })
  const out = temp()
  const writer = openWriter(out, 'dir')
  const manifest = await exportProject(api, io, 'https://cms.test', 'acme', writer, options(over))
  return { manifest, reader: await openReader(out), io, out }
}

const everyPath = () => {
  const paths = [`assets/${AS1}`, `assets/${AS2}`, 'assets/index.json']
  for (const env of ['main', 'staging']) {
    for (const key of [LISTED, INDEX, COMPONENT]) {
      for (const locale of LOCALES) paths.push(documentPath(env, key, locale))
    }
  }
  return [...paths, 'environments.json', 'folders.json', 'manifest.json', 'project.json'].sort()
}

describe('exportProject', () => {
  it('writes the whole project in the frozen layout', async () => {
    const lines: string[] = []
    const { manifest, reader } = await walk(backupFake(), { progress: (l) => lines.push(l) })

    expect(await reader.list('')).toEqual(everyPath())
    expect(manifest).toEqual({
      format: 1,
      cli: '0.1.0',
      apiUrl: 'https://cms.test',
      project: 'acme',
      createdAt: '2026-09-18T12:00:00.000Z',
      // 2 environments x 3 keys x 2 locales, 2 versions each.
      counts: {
        environments: 2,
        documents: 12,
        versions: 24,
        assets: 2,
        bytes: ASSET_BYTES[AS1].length + ASSET_BYTES[AS2].length,
      },
      // Neither list is this tool's to hold; the archive says so rather than
      // leaving a reader to wonder where keys.json went.
      skipped: [
        { what: 'keys', reason: 'API keys are managed on the dashboard and are not exported.' },
        {
          what: 'members',
          reason: 'Members are managed on the dashboard and are not exported.',
        },
      ],
    })
    expect(await reader.json('project.json')).toEqual(PROJECT)
    expect(await reader.json('environments.json')).toEqual(ENVIRONMENTS)
    expect(await reader.json('folders.json')).toEqual(FOLDERS)
    // One line per environment; nothing every 50 documents at this size.
    expect(lines).toEqual(['main: 6 documents, 12 versions', 'staging: 6 documents, 12 versions'])
  })

  it('archives each document with its publish pointer and its bodies, newest first', async () => {
    const { reader } = await walk(backupFake())
    const live = await reader.json<ArchivedDocument>(documentPath('main', LISTED, 'en-US'))
    expect(live.document).toEqual(documentView(LISTED, 'en-US'))
    expect(live.published).toBe(2)
    expect(live.versions.map((v) => v.number)).toEqual([2, 1])
    expect(live.versions[0].body).toEqual(bodyOf('main', LISTED, 'en-US', 2))
    expect(live.versions[1].body).toEqual(bodyOf('main', LISTED, 'en-US', 1))
    // The body lives under `body`; the wire's `content` is not carried twice.
    expect(live.versions[0]).not.toHaveProperty('content')

    // The listing hides `_index`; the component is fetched for each name `schemas` answers.
    const index = await reader.json<ArchivedDocument>(documentPath('staging', INDEX, 'de-DE'))
    expect(index.document.key).toBe(INDEX)
    expect(index.published).toBeNull()
    const component = await reader.json<ArchivedDocument>(documentPath('main', COMPONENT, 'en-US'))
    expect(component.document.key).toBe(COMPONENT)
    expect(component.versions).toHaveLength(2)
  })

  it('archives the root `_index`, which no key implies and the listing hides', async () => {
    const { manifest, reader } = await walk(backupFake({ rootIndex: true }))
    expect(await reader.list('envs/main/documents/')).toContain(
      documentPath('main', ROOT_INDEX, 'en-US'),
    )
    const root = await reader.json<ArchivedDocument>(documentPath('main', ROOT_INDEX, 'de-DE'))
    expect(root.document.key).toBe(ROOT_INDEX)
    expect(root.versions).toHaveLength(2)
    // 2 environments x 4 keys x 2 locales, 2 versions each.
    expect(manifest.counts).toMatchObject({ documents: 16, versions: 32 })
  })

  it('archives a folder that holds nothing but its `_index`, which only the listing can name', async () => {
    const { manifest, reader } = await walk(backupFake({ emptyFolderIndex: true }))
    expect(await reader.list('envs/main/documents/empty/')).toEqual([
      documentPath('main', EMPTY_INDEX, 'de-DE'),
      documentPath('main', EMPTY_INDEX, 'en-US'),
    ])
    // 2 environments x 4 keys x 2 locales, 2 versions each.
    expect(manifest.counts).toMatchObject({ documents: 16, versions: 32 })
  })

  it('archives the asset index without url, sorted by id, and verifies the bytes', async () => {
    const fake = backupFake()
    const { reader } = await walk(fake)
    const index = await reader.json<AssetView[]>('assets/index.json')
    expect(index.map((a) => a.id)).toEqual([AS1, AS2])
    expect(index[0]).not.toHaveProperty('url')
    expect(index[0]).toMatchObject({ name: 'one.png', sha256: ASSETS[0].sha256, folderId: null })
    expect(index[1]).toMatchObject({ name: 'two.pdf', visibility: 'private', folderId: 'f2' })
    expect(await reader.bytes(`assets/${AS1}`)).toEqual(ASSET_BYTES[AS1])
    expect(await reader.bytes(`assets/${AS2}`)).toEqual(ASSET_BYTES[AS2])
    // The signed URL is fetched as it stands, without the management credential on it.
    const bytes = fake.calls.filter((c) => c.path.startsWith('/two.pdf'))
    expect(bytes).toHaveLength(1)
    expect(bytes[0].headers.get('authorization')).toBeNull()
  })

  it('stops when an asset’s bytes do not match its sha256', async () => {
    await expect(walk(backupFake({ corruptAsset: AS2 }))).rejects.toThrow(CliError)
    await expect(walk(backupFake({ corruptAsset: AS2 }))).rejects.toThrow(
      new RegExp(`two\\.pdf \\(${AS2}\\)`),
    )
  })

  it('--no-assets keeps the index and leaves the bytes out', async () => {
    const fake = backupFake()
    const { manifest, reader } = await walk(fake, { assets: false })
    expect(await reader.list('assets/')).toEqual(['assets/index.json'])
    expect(manifest.counts).toMatchObject({ assets: 2, bytes: 0 })
    expect(fake.calls.some((c) => c.path.startsWith('/one.png'))).toBe(false)
  })

  it('walks only the environments it was given', async () => {
    const { manifest, reader } = await walk(backupFake(), { envs: ['staging'] })
    expect(manifest.counts).toMatchObject({ environments: 1, documents: 6, versions: 12 })
    expect(await reader.list('envs/main/')).toEqual([])
    expect(await reader.list('envs/staging/')).toHaveLength(6)
  })

  it('names an environment the project does not have, as a usage problem', async () => {
    await expect(walk(backupFake(), { envs: ['nope'] })).rejects.toThrow(UsageError)
    await expect(walk(backupFake(), { envs: ['nope'] })).rejects.toThrow(/it has main, staging/)
  })

  it('never asks for keys or members, and writes neither file', async () => {
    const fake = backupFake()
    const { reader } = await walk(fake)
    expect(fake.calls.map((c) => c.path).filter((p) => /\/(keys|members)$/.test(p))).toEqual([])
    await expect(reader.json('keys.json')).rejects.toThrow()
    await expect(reader.json('members.json')).rejects.toThrow()
  })

  it('stops the walk on the first failure, with nothing left running', async () => {
    const ran: number[] = []
    let open = 0
    const failed = pool([...Array(10).keys()], 2, async (item) => {
      ran.push(item)
      open += 1
      await new Promise((resolve) => setTimeout(resolve, 1))
      open -= 1
      if (item === 2) throw new CliError('item 3 could not be read')
      return item
    })
    await expect(failed).rejects.toThrow('item 3 could not be read')
    // Two were in flight when item 3 failed; nothing past them was ever started.
    expect(ran).toContain(2)
    expect(Math.max(...ran)).toBeLessThanOrEqual(3)
    // The error surfaces only once nothing is still writing into the archive.
    expect(open).toBe(0)
  })

  it('holds at most `concurrency` document reads open at once', async () => {
    const fake = backupFake()
    await walk(fake)
    expect(fake.peak()).toBe(4)
    const one = backupFake()
    await walk(one, { concurrency: 1 })
    expect(one.peak()).toBe(1)
  })
})
