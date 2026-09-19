import { describe, expect, it } from 'vitest'
import { createApi } from '../../src/api/client.js'
import { planRestore, restoreAsDrafts, rewriteAssetPointers } from '../../src/backup/restore.js'
import { fakeIo } from '../helpers/fake-io.js'
import {
  ASSETS,
  ASSET_BYTES,
  COMPONENT,
  INDEX,
  LISTED,
  backupArchive,
  bodyOf,
  targetFake,
} from './fixtures.js'

function target(fake: ReturnType<typeof targetFake>) {
  return createApi({
    apiUrl: 'https://cms.test',
    credential: { keyId: 'k', secret: 's' },
    fetch: fake.fetch,
    version: '0.1.0',
  })
}

const bulkCalls = (fake: ReturnType<typeof targetFake>) =>
  fake.calls.filter((c) => c.path.endsWith('/sync/bulk'))

describe('rewriteAssetPointers', () => {
  const map = new Map([['as1', 'held-1']])

  it('rewrites every pointer at any depth and leaves the rest alone', () => {
    expect(
      rewriteAssetPointers(
        {
          $asset: 'as1',
          deep: { deeper: [{ $asset: 'as1' }, { $asset: 'unknown' }] },
          text: 'as1',
          n: 1,
          nothing: null,
          block: { kind: 'image', $asset: 'as1', alt: 'x' },
        },
        map,
      ),
    ).toEqual({
      $asset: 'held-1',
      deep: { deeper: [{ $asset: 'held-1' }, { $asset: 'unknown' }] },
      text: 'as1',
      n: 1,
      nothing: null,
      block: { kind: 'image', $asset: 'held-1', alt: 'x' },
    })
  })

  it('leaves a body that names no asset exactly as it was', () => {
    const body = { a: [1, 'two', { three: true }] }
    expect(rewriteAssetPointers(body, map)).toEqual(body)
    expect(rewriteAssetPointers('a string', map)).toBe('a string')
  })
})

describe('planRestore', () => {
  it('reuses an asset the target already holds and uploads the other', async () => {
    const fake = targetFake()
    const plan = await planRestore(target(fake), 'target', 'main', await backupArchive())
    expect(plan.assets).toEqual([
      {
        id: 'as1',
        name: 'one.png',
        sha256: ASSETS[0].sha256,
        action: 'reuse',
        existingId: 'held-1',
      },
      { id: 'as2', name: 'two.pdf', sha256: ASSETS[1].sha256, action: 'upload' },
    ])
    // Only an upload needs a folder; `as2` was archived under `media/photos`.
    expect(plan.folders).toEqual(['media/photos'])
  })

  it('plans one environment of the archive: the target key, else the default', async () => {
    const fake = targetFake()
    const reader = await backupArchive()
    const main = await planRestore(target(fake), 'target', 'main', reader)
    expect(main.documents).toEqual(
      [
        { key: COMPONENT, locale: 'de-DE' },
        { key: COMPONENT, locale: 'en-US' },
        { key: INDEX, locale: 'de-DE' },
        { key: INDEX, locale: 'en-US' },
        { key: LISTED, locale: 'de-DE' },
        { key: LISTED, locale: 'en-US' },
      ].map((d) => ({ env: 'main', ...d, version: 2, published: d.key === LISTED })),
    )
    const staging = await planRestore(target(fake), 'target', 'staging', reader)
    expect(staging.documents.every((d) => d.env === 'staging')).toBe(true)
    // No `preview` in the archive: the archive's default environment is restored.
    const preview = await planRestore(target(fake), 'target', 'preview', reader)
    expect(preview.documents.every((d) => d.env === 'main')).toBe(true)
  })
})

describe('restore', () => {
  it('creates folders, uploads, pushes rewritten bodies and publishes', async () => {
    const fake = targetFake()
    const api = target(fake)
    const reader = await backupArchive()
    const plan = await planRestore(api, 'target', 'main', reader)
    const lines: string[] = []
    const counts = await restoreAsDrafts(api, fakeIo(), 'target', 'main', reader, plan, {
      publish: true,
      progress: (l) => lines.push(l),
    })
    expect(counts).toEqual({
      uploaded: 1,
      reused: 1,
      created: 4,
      updated: 2,
      unchanged: 0,
      published: 2,
    })

    // The folder path is rebuilt under the target before the file goes into it.
    const made = fake.calls.filter(
      (c) => c.method === 'POST' && c.path === '/api/v1/projects/target/folders',
    )
    expect(made.map((c) => c.body)).toEqual([
      { name: 'media', parentId: null },
      { name: 'photos', parentId: 'nf1' },
    ])
    const upload = fake.calls.find(
      (c) => c.method === 'POST' && c.path === '/api/v1/projects/target/assets',
    )
    const form = upload?.body as FormData
    expect((form.get('file') as File).name).toBe('two.pdf')
    expect(new Uint8Array(await (form.get('file') as File).arrayBuffer())).toEqual(ASSET_BYTES.as2)
    expect(form.get('visibility')).toBe('private')
    expect(form.get('folder')).toBe('nf2')

    // `_schemas/` goes first, in a batch of its own, so the bodies bound to it validate.
    const batches = bulkCalls(fake)
    expect(batches).toHaveLength(2)
    const first = batches[0].body as { documents: Array<{ key: string }> }
    expect(first.documents.map((d) => d.key)).toEqual([COMPONENT, COMPONENT])
    const rest = batches[1].body as { documents: Array<Record<string, unknown>> }
    expect(rest.documents.map((d) => d.key)).toEqual([INDEX, INDEX, LISTED, LISTED])

    const intro = rest.documents.find((d) => d.key === LISTED && d.locale === 'en-US')!
    expect(intro).toEqual({
      key: LISTED,
      locale: 'en-US',
      type: 'json',
      title: `${LISTED} (en-US)`,
      order: 0,
      tags: ['backed-up'],
      searchable: true,
      schema: 'hero',
      message: 'Restored from backup 2026-09-18T12:00:00.000Z',
      content: {
        ...bodyOf('main', LISTED, 'en-US', 2),
        hero: { image: { $asset: 'held-1' } },
        blocks: [{ kind: 'text', text: 'hi' }, { media: { $asset: 'new-as2' } }],
      },
    })
    // A restore overwrites: it names no base.
    expect(intro).not.toHaveProperty('baseHash')
    expect(rest.documents.every((d) => !('baseHash' in d))).toBe(true)
    expect(batches[1].body).not.toHaveProperty('scope')

    // Exactly the documents whose archived `published` was not null.
    const publishes = fake.calls.filter((c) => c.path.endsWith('/publish'))
    expect(publishes).toHaveLength(1)
    expect((publishes[0].body as { documents: unknown[] }).documents).toEqual([
      { key: LISTED, locale: 'de-DE' },
      { key: LISTED, locale: 'en-US' },
    ])
    expect(lines.length).toBeGreaterThan(0)
  })

  it('publishes nothing without --publish', async () => {
    const fake = targetFake()
    const api = target(fake)
    const reader = await backupArchive()
    const plan = await planRestore(api, 'target', 'main', reader)
    const counts = await restoreAsDrafts(api, fakeIo(), 'target', 'main', reader, plan, {
      publish: false,
    })
    expect(counts.published).toBe(0)
    expect(fake.calls.some((c) => c.path.endsWith('/publish'))).toBe(false)
  })
})
