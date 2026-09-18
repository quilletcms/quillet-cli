import { createHash, randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApi } from '../../src/api/client.js'
import { openReader, openWriter, type ArchiveReader } from '../../src/backup/archive.js'
import { exportProject } from '../../src/backup/export.js'
import type { components } from '../../src/api/schema.js'
import { fakeApi, type Answer } from '../helpers/fake-api.js'
import { fakeIo } from '../helpers/fake-io.js'

type DocumentView = components['schemas']['DocumentView']
type VersionView = components['schemas']['VersionView']
type AssetView = components['schemas']['AssetView']

const AT = '2026-09-01T10:00:00.000Z'

export const LOCALES = ['en-US', 'de-DE']
export const ENVS = ['main', 'staging']
/** One document the listing answers, one `_index` it hides, one `_schemas/` component. */
export const LISTED = 'docs/intro'
export const INDEX = 'docs/_index'
export const COMPONENT = '_schemas/hero'
export const KEYS = [LISTED, INDEX, COMPONENT]

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

export const ASSET_BYTES: Record<string, Uint8Array> = {
  as1: new TextEncoder().encode('the first file'),
  as2: new TextEncoder().encode('the second file'),
}

export const ASSETS: AssetView[] = [
  {
    id: 'as1',
    name: 'one.png',
    mime: 'image/png',
    size: ASSET_BYTES.as1.length,
    sha256: sha256(ASSET_BYTES.as1),
    width: 10,
    height: 10,
    animated: false,
    alt: 'the first',
    visibility: 'public',
    folderId: null,
    url: 'https://cdn.test/one.png',
    variants: null,
    createdBy: 'u1',
    createdAt: AT,
    updatedAt: AT,
  },
  {
    id: 'as2',
    name: 'two.pdf',
    mime: 'application/pdf',
    size: ASSET_BYTES.as2.length,
    sha256: sha256(ASSET_BYTES.as2),
    width: null,
    height: null,
    animated: false,
    alt: null,
    visibility: 'private',
    folderId: 'f2',
    url: 'https://cdn.test/two.pdf?exp=1789&sig=abc',
    variants: null,
    createdBy: 'u1',
    createdAt: AT,
    updatedAt: AT,
  },
]

export const FOLDERS: components['schemas']['FolderView'][] = [
  { id: 'f1', name: 'media', parentId: null, createdBy: 'u1', createdAt: AT, updatedAt: AT },
  { id: 'f2', name: 'photos', parentId: 'f1', createdBy: 'u1', createdAt: AT, updatedAt: AT },
]

export const PROJECT: components['schemas']['ProjectView'] = {
  id: 'p1',
  slug: 'acme',
  name: 'Acme',
  defaultLocale: 'en-US',
  locales: LOCALES,
  settings: {},
  createdAt: AT,
  role: null,
  limits: { assetMaxBytes: 1_000_000 },
}

export const ENVIRONMENTS: components['schemas']['EnvironmentView'][] = [
  { id: 'e1', key: 'main', name: 'Main', isDefault: true, createdAt: AT },
  { id: 'e2', key: 'staging', name: 'Staging', isDefault: false, createdAt: AT },
]

/** Pointers at both assets, one two levels down and one inside an array. */
export const bodyOf = (env: string, key: string, locale: string, version: number) => ({
  title: `${key} ${locale} v${version} in ${env}`,
  hero: { image: { $asset: 'as1' } },
  blocks: [{ kind: 'text', text: 'hi' }, { media: { $asset: 'as2' } }],
})

export const documentView = (key: string, locale: string): DocumentView => ({
  key,
  locale,
  type: 'json',
  title: `${key} (${locale})`,
  order: key === INDEX ? 3 : 0,
  tags: ['backed-up'],
  searchable: key !== COMPONENT,
  searchableSource: 'document',
  schema: key === LISTED ? 'hero' : null,
  effectiveSchema: key === LISTED ? 'hero' : null,
  schemaSource: key === LISTED ? 'document' : null,
  preview: null,
  version: 2,
  contentHash: 'hash-2',
  publishedVersion: key === LISTED ? 2 : null,
  createdBy: 'u1',
  createdAt: AT,
  updatedAt: AT,
})

const versionView = (env: string, key: string, locale: string, number: number): VersionView => ({
  number,
  contentHash: `hash-${number}`,
  message: `v${number}`,
  createdBy: 'u1',
  createdAt: AT,
  publishedAt: number === 2 && key === LISTED ? AT : null,
  unpublishedAt: null,
  content: bodyOf(env, key, locale, number),
})

export interface FakeOptions {
  /** Answer the asset bytes with something that does not match the archived sha256. */
  corruptAsset?: string
  /** Answer `keys` and `members` with a 403, as a `cli` key gets. */
  ownerRoutes?: 'forbidden' | 'ok'
}

/**
 * One project, two environments, two locales, three documents of two versions each and
 * two files — the shape §8.1 has to carry. The counter records how many document reads
 * the walk had open at once.
 */
export function backupFake(options: FakeOptions = {}) {
  let open = 0
  let peak = 0
  const yieldOnce = async () => {
    open += 1
    peak = Math.max(peak, open)
    await new Promise((resolve) => setTimeout(resolve, 1))
    open -= 1
  }
  const forbidden = (what: string): Answer => [
    403,
    {
      error: 'forbidden',
      message: `This needs the owner role, which an API key never has (${what}).`,
    },
  ]
  const ownerRoute = (what: string, body: unknown): Answer =>
    options.ownerRoutes === 'ok' ? [200, body] : forbidden(what)

  const fake = fakeApi({
    'GET /api/v1/projects/acme/environments': () => [200, ENVIRONMENTS],
    'GET /api/v1/projects/acme/folders': () => [200, { items: FOLDERS }],
    'GET /api/v1/projects/acme/assets': () => [
      200,
      // Newest first, so the archive's index has to sort by id itself.
      { items: [ASSETS[1], ASSETS[0]], nextCursor: null, usage: { bytes: 28, quotaBytes: null } },
    ],
    'GET /api/v1/projects/acme/keys': () => ownerRoute('keys', []),
    'GET /api/v1/projects/acme/members': () => ownerRoute('members', []),
    'GET /api/v1/projects/acme': () => [200, PROJECT],
    'GET /api/v1/projects/acme/envs/*': async ({ url }) => {
      const [env, kind, ...rest] = url.pathname.split('/envs/')[1].split('/')
      const key = rest.join('/')
      const locale = url.searchParams.get('locale') ?? 'en-US'
      if (kind === 'schemas') {
        return [200, { items: [{ name: 'hero', version: 1, publishedVersion: 1, documents: 1 }] }]
      }
      if (kind === 'documents' && key === '') {
        return [200, { items: [documentView(LISTED, locale)], nextCursor: null }]
      }
      if (kind === 'documents') {
        await yieldOnce()
        if (!KEYS.includes(key)) return [404, { error: 'not_found', message: `No ${key}` }]
        return [200, documentView(key, locale)]
      }
      if (kind === 'versions') {
        await yieldOnce()
        if (!KEYS.includes(key)) return [404, { error: 'not_found', message: `No ${key}` }]
        // Two pages, newest first, so the walk has to follow the cursor.
        return url.searchParams.get('cursor')
          ? [200, { items: [versionView(env, key, locale, 1)], nextCursor: null }]
          : [200, { items: [versionView(env, key, locale, 2)], nextCursor: 'page-2' }]
      }
      return [404, { error: 'not_found', message: `No route for ${url.pathname}` }]
    },
    'GET /one.png': () => [200, ASSET_BYTES[options.corruptAsset === 'as1' ? 'as2' : 'as1']],
    'GET /two.pdf': () => [200, ASSET_BYTES[options.corruptAsset === 'as2' ? 'as1' : 'as2']],
  })
  return { ...fake, peak: () => peak }
}

/** A different project that already holds the bytes of `as1` under another id. */
export function targetFake() {
  let folders = 0
  return fakeApi({
    'GET /api/v1/projects/target/assets': () => [
      200,
      {
        items: [{ ...ASSETS[0], id: 'held-1', name: 'already-here.png', folderId: null }],
        nextCursor: null,
        usage: { bytes: 14, quotaBytes: null },
      },
    ],
    'GET /api/v1/projects/target/folders': () => [200, { items: [] }],
    'POST /api/v1/projects/target/folders': ({ body }): Answer => {
      const { name, parentId } = body as { name: string; parentId: string | null }
      return [
        201,
        { id: `nf${++folders}`, name, parentId, createdBy: 'u', createdAt: AT, updatedAt: AT },
      ]
    },
    'POST /api/v1/projects/target/assets': ({ body }): Answer => {
      const form = body as FormData
      return [
        201,
        {
          ...ASSETS[1],
          id: 'new-as2',
          folderId: form.get('folder'),
          name: (form.get('file') as File).name,
        },
      ]
    },
    'POST /api/v1/projects/target/envs/*': ({ path, body }): Answer => {
      const sent = body as { documents: Array<{ key: string; locale: string }> }
      if (path.endsWith('/sync/bulk')) {
        return [
          200,
          {
            results: sent.documents.map((d) => ({
              key: d.key,
              locale: d.locale,
              status: d.key.startsWith('_schemas/') ? 'updated' : 'created',
              version: 1,
            })),
          },
        ]
      }
      return [
        200,
        {
          results: sent.documents.map((d) => ({
            key: d.key,
            locale: d.locale,
            status: 'published',
            version: 1,
            publishedAt: AT,
          })),
        },
      ]
    },
  })
}

/** The archive `backupFake` produces, written to a temporary directory and read back. */
export async function backupArchive(): Promise<ArchiveReader> {
  const fake = backupFake()
  const api = createApi({
    apiUrl: 'https://cms.test',
    credential: { keyId: 'k', secret: 's' },
    fetch: fake.fetch,
    version: '0.1.0',
  })
  const out = join(tmpdir(), `quillet-archive-${randomUUID()}`, 'backup')
  await exportProject(
    api,
    fakeIo({ fetch: fake.fetch }),
    'https://cms.test',
    'acme',
    openWriter(out, 'dir'),
    {
      assets: true,
      concurrency: 4,
    },
  )
  return openReader(out)
}
