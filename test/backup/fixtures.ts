import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createApi } from '../../src/api/client.js'
import {
  documentPath,
  openReader,
  openWriter,
  type ArchiveReader,
} from '../../src/backup/archive.js'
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
/** The project's own settings document, which no other key implies. */
export const ROOT_INDEX = '_index'
export const COMPONENT = '_schemas/hero'
export const KEYS = [LISTED, INDEX, COMPONENT]

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

/**
 * Two asset ids shaped as the CMS mints them: RFC 4648 base32, lower-cased, 26
 * characters. `AS1` sorts before `AS2`, so the archive's index order is theirs.
 */
export const AS1 = 'abcdefghijklmnopqrstuvwxyz'
export const AS2 = 'bcdefghijklmnopqrstuvwxyz2'

export const ASSET_BYTES: Record<string, Uint8Array> = {
  [AS1]: new TextEncoder().encode('the first file'),
  [AS2]: new TextEncoder().encode('the second file'),
}

export const ASSETS: AssetView[] = [
  {
    id: AS1,
    name: 'one.png',
    mime: 'image/png',
    size: ASSET_BYTES[AS1].length,
    sha256: sha256(ASSET_BYTES[AS1]),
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
    id: AS2,
    name: 'two.pdf',
    mime: 'application/pdf',
    size: ASSET_BYTES[AS2].length,
    sha256: sha256(ASSET_BYTES[AS2]),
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
  hero: { image: { $asset: AS1 } },
  blocks: [{ kind: 'text', text: 'hi' }, { media: { $asset: AS2 } }],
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
  /** A project that has a root `_index`; without this the fetch by key 404s, as most do. */
  rootIndex?: boolean
  /** A folder holding nothing but its `_index`, which only a listing asked to include them names. */
  emptyFolderIndex?: boolean
}

export const EMPTY_INDEX = 'empty/_index'

/**
 * One project, two environments, two locales, three documents of two versions each and
 * two files — the shape §8.1 has to carry. The counter records how many document reads
 * the walk had open at once.
 */
export function backupFake(options: FakeOptions = {}) {
  const keys = [
    ...KEYS,
    ...(options.rootIndex ? [ROOT_INDEX] : []),
    ...(options.emptyFolderIndex ? [EMPTY_INDEX] : []),
  ]
  let open = 0
  let peak = 0
  const yieldOnce = async () => {
    open += 1
    peak = Math.max(peak, open)
    await new Promise((resolve) => setTimeout(resolve, 1))
    open -= 1
  }
  const fake = fakeApi({
    'GET /api/v1/projects/acme/environments': () => [200, ENVIRONMENTS],
    'GET /api/v1/projects/acme/folders': () => [200, { items: FOLDERS }],
    'GET /api/v1/projects/acme/assets': () => [
      200,
      // Newest first, so the archive's index has to sort by id itself.
      { items: [ASSETS[1], ASSETS[0]], nextCursor: null, usage: { bytes: 28, quotaBytes: null } },
    ],
    'GET /api/v1/projects/acme': () => [200, PROJECT],
    'GET /api/v1/projects/acme/envs/*': async ({ url }) => {
      const [env, kind, ...rest] = url.pathname.split('/envs/')[1].split('/')
      const key = rest.join('/')
      const locale = url.searchParams.get('locale') ?? 'en-US'
      if (kind === 'schemas') {
        return [200, { items: [{ name: 'hero', version: 1, publishedVersion: 1, documents: 1 }] }]
      }
      if (kind === 'documents' && key === '') {
        // The listing hides every `_index` unless asked to include them (a backup asks).
        const items = [documentView(LISTED, locale)]
        if (options.emptyFolderIndex && url.searchParams.get('includeIndex') === 'true') {
          items.push(documentView(EMPTY_INDEX, locale))
        }
        return [200, { items, nextCursor: null }]
      }
      if (kind === 'documents') {
        await yieldOnce()
        if (!keys.includes(key)) return [404, { error: 'not_found', message: `No ${key}` }]
        return [200, documentView(key, locale)]
      }
      if (kind === 'versions') {
        await yieldOnce()
        if (!keys.includes(key)) return [404, { error: 'not_found', message: `No ${key}` }]
        // Two pages, newest first, so the walk has to follow the cursor.
        return url.searchParams.get('cursor')
          ? [200, { items: [versionView(env, key, locale, 1)], nextCursor: null }]
          : [200, { items: [versionView(env, key, locale, 2)], nextCursor: 'page-2' }]
      }
      return [404, { error: 'not_found', message: `No route for ${url.pathname}` }]
    },
    'GET /one.png': () => [200, ASSET_BYTES[options.corruptAsset === AS1 ? AS2 : AS1]],
    'GET /two.pdf': () => [200, ASSET_BYTES[options.corruptAsset === AS2 ? AS1 : AS2]],
  })
  return { ...fake, peak: () => peak }
}

/** The ids the *target* project holds: the match for `AS1`, and the upload of `AS2`. */
/** `auth/me` for the credential a restore runs with: a person, who reaches everything. */
export const PERSON_ME = {
  id: 'u1',
  email: 'ann@example.test',
  name: 'Ann',
  kind: 'user',
  via: 'token',
}

/** The other half of that union: a `cli` key, bound to one environment or to none. */
export const keyMe = (env: string | null) => ({
  kind: 'key',
  keyId: 'qk_1',
  name: 'deploy',
  project: 'target',
  env,
  scopes: ['content:read', 'content:write', 'content:publish'],
})

export const HELD_1 = 'cdefghijklmnopqrstuvwxyz23'
export const NEW_AS2 = 'defghijklmnopqrstuvwxyz234'

/** A different project that already holds the bytes of `AS1` under another id. */
export function targetFake(options: { me?: unknown } = {}) {
  let folders = 0
  return fakeApi({
    'GET /api/v1/auth/me': (): Answer => [200, options.me ?? PERSON_ME],
    // The slug a restore rewrites the bodies' asset URLs to; `target` is its id here as
    // well as its slug, so a restore that asked for neither would look the same.
    'GET /api/v1/projects/target': (): Answer => [
      200,
      { ...PROJECT, id: 'p2', slug: 'target', name: 'Target' },
    ],
    'GET /api/v1/projects/target/assets': () => [
      200,
      {
        items: [{ ...ASSETS[0], id: HELD_1, name: 'already-here.png', folderId: null }],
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
          id: NEW_AS2,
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

/** What `POST /import` was sent, once the fake has ungzipped it. */
export interface StagedBody {
  manifest: { format: number; project?: string; createdAt?: string }
  environments: Array<{ key: string }>
  folders: Array<{ id: string; name: string; parentId: string | null }>
  assets: Array<{ id: string; sha256: string }>
  documents: Record<string, Array<{ published: number | null; versions: unknown[] }>>
}

export interface ImportFakeOptions {
  /** Asset ids the target project already holds; the rest have to be uploaded. */
  reused?: string[]
  /** Ids whose bytes the server reports as already arrived — a resumed upload. */
  received?: string[]
  /** Environments the commit rolls back, which makes the answer a 207. */
  failed?: string[]
  /** What the schemas now in force make of the restored documents. */
  warnings?: Array<{ env: string; key: string; locale: string; errors: Record<string, string> }>
  /**
   * A CMS with no import route. Its answer is a 404 in this API's own envelope:
   * the global filter wraps an unmatched route like everything else, so the
   * envelope proves nothing and only the status and the route can be read.
   */
  noRoute?: boolean
  /** The environments the target project holds; both of the archive's by default. */
  environments?: string[]
  /** What `auth/me` answers for the credential in force; a person by default. */
  me?: unknown
}

const EXPIRES = '2026-09-18T13:00:00.000Z'
const IMPORT_ID = 'im1'

/**
 * The import route, with enough state to answer a resumed upload: what was staged,
 * which bytes have arrived, what was committed and whether it was aborted.
 */
export function importFake(options: ImportFakeOptions = {}) {
  const held = new Set(options.reused ?? [])
  const store = {
    id: IMPORT_ID,
    staged: null as StagedBody | null,
    encoding: null as string | null,
    needed: [] as string[],
    reused: [] as string[],
    received: new Set<string>(options.received ?? []),
    sizes: new Map<string, number>(),
    environments: [] as string[],
    committed: [] as string[],
    aborted: false,
    commits: 0,
  }
  const stateView = () => ({
    id: store.id,
    state: 'staging',
    expiresAt: EXPIRES,
    environments: store.environments,
    committed: store.committed,
    assets: {
      needed: store.needed,
      reused: store.reused,
      received: [...store.received],
      missing: store.needed.filter((id) => !store.received.has(id)),
    },
  })
  const fake = fakeApi({
    'GET /api/v1/auth/me': (): Answer => [200, options.me ?? PERSON_ME],
    'GET /api/v1/projects/target/environments': () => [
      200,
      options.environments
        ? options.environments.map((key, at) => ({
            id: `e${at + 1}`,
            key,
            name: key,
            isDefault: at === 0,
            createdAt: AT,
          }))
        : ENVIRONMENTS,
    ],
    'POST /api/v1/projects/target/import': ({ headers, body }): Answer => {
      if (options.noRoute) {
        return [404, { error: 'not_found', message: 'Cannot POST /api/v1/projects/target/import' }]
      }
      store.encoding = headers.get('content-encoding')
      if (store.encoding !== 'gzip') {
        return [
          422,
          { error: 'validation_failed', message: 'Send the archive gzipped.', fields: {} },
        ]
      }
      const staged = JSON.parse(gunzipSync(body as Uint8Array).toString('utf8')) as StagedBody
      store.staged = staged
      store.environments = Object.keys(staged.documents)
      const ids = staged.assets.map((asset) => asset.id)
      store.reused = ids.filter((id) => held.has(id))
      store.needed = ids.filter((id) => !held.has(id))
      return [
        201,
        {
          id: store.id,
          expiresAt: EXPIRES,
          assets: { needed: store.needed, reused: store.reused },
          environments: store.environments,
        },
      ]
    },
    'PUT /api/v1/projects/target/import/*': ({ path, headers, body }): Answer => {
      const id = path.split('/assets/')[1]
      if (!headers.get('content-length')) {
        return [
          422,
          {
            error: 'validation_failed',
            message: 'Could not store these bytes.',
            fields: { form: 'Send these bytes with a Content-Length.' },
          },
        ]
      }
      store.received.add(id)
      store.sizes.set(id, (body as Uint8Array).byteLength)
      return [200, stateView()]
    },
    'POST /api/v1/projects/target/import/*': ({ body }): Answer => {
      store.commits += 1
      const asked = (body as { environments?: string[] }).environments ?? store.environments
      const failed = (options.failed ?? []).filter((env) => asked.includes(env))
      const committed = asked.filter((env) => !failed.includes(env))
      store.committed = committed
      const records = committed.flatMap((env) => store.staged?.documents[env] ?? [])
      return [
        failed.length > 0 ? 207 : 200,
        {
          committed,
          counts: {
            documents: records.length,
            versions: records.reduce((n, record) => n + record.versions.length, 0),
            assets: store.needed.length,
            published: records.filter((record) => record.published !== null).length,
          },
          warnings: options.warnings ?? [],
          ...(failed.length > 0
            ? { failed: failed.map((env) => ({ env, error: 'The transaction was rolled back.' })) }
            : {}),
        },
      ]
    },
    'DELETE /api/v1/projects/target/import/*': (): Answer => {
      store.aborted = true
      return [204]
    },
    'GET /api/v1/projects/target/import/*': ({ path }): Answer => {
      if (options.noRoute) {
        return [404, { error: 'not_found', message: 'Cannot GET this path' }]
      }
      const id = path.split('/import/')[1]
      if (id !== store.id || !store.staged) {
        return [404, { error: 'not_found', message: 'No such import.' }]
      }
      return [200, stateView()]
    },
  })
  return { ...fake, store }
}

/** The id of a file no archive here carries: a body naming it cannot be rewritten. */
export const GONE = 'zzzzzzzzzzzzzzzzzzzzzzzzzz'

/** The Markdown key the hand-written archive below holds, in the one locale it has. */
export const GUIDE = 'docs/guide'

/**
 * A Markdown body naming files the way one does: the relative form the CMS writes now,
 * the absolute one it used to, another project's URL, and a file this archive does not
 * carry. The last two are what a restore has to leave alone.
 */
export const MARKDOWN =
  '# Guide\n\n' +
  `![one](/d/v1/acme/assets/${AS1})\n` +
  `![two](https://cms.test/d/v1/acme/assets/${AS2}?w=320&fit=cover)\n` +
  `![elsewhere](/d/v1/other/assets/${AS1})\n` +
  `![gone](/d/v1/acme/assets/${GONE})\n`

/**
 * An archive written by hand rather than by `exportProject`: one `md` document whose body
 * is a string, the two files of `ASSETS`, and — unless `slug` is `null` — the `project.json`
 * that records which project the body's URLs name. `null` is the archive of a CLI that
 * wrote none, which a restore still has to read.
 */
export function writeMarkdownArchive(
  options: { slug?: string | null; body?: string } = {},
): string {
  const root = join(tmpdir(), `quillet-md-${randomUUID()}`, 'backup')
  const write = (path: string, content: string | Uint8Array) => {
    const file = join(root, ...path.split('/'))
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, content)
  }
  const json = (value: unknown) => JSON.stringify(value, null, 2) + '\n'

  write(
    'manifest.json',
    json({
      format: 1,
      cli: '0.1.0',
      apiUrl: 'https://cms.test',
      project: 'acme',
      createdAt: '2026-09-18T12:00:00.000Z',
      counts: { environments: 1, documents: 1, versions: 1, assets: 2, bytes: 29 },
      skipped: [],
    }),
  )
  if (options.slug !== null)
    write('project.json', json({ ...PROJECT, slug: options.slug ?? 'acme' }))
  write('environments.json', json([ENVIRONMENTS[0]]))
  write('folders.json', json(FOLDERS))
  // The index the exporter writes: every field but `url`, which is signed and expiring.
  write(
    'assets/index.json',
    json(
      ASSETS.map((asset) => {
        const rest = { ...asset }
        delete (rest as { url?: string }).url
        return rest
      }),
    ),
  )
  for (const asset of ASSETS) write(`assets/${asset.id}`, ASSET_BYTES[asset.id])
  write(
    documentPath('main', GUIDE, 'en-US'),
    json({
      document: {
        ...documentView(GUIDE, 'en-US'),
        type: 'md',
        schema: null,
        effectiveSchema: null,
      },
      published: null,
      versions: [
        {
          number: 1,
          contentHash: 'hash-1',
          message: 'v1',
          createdBy: 'u1',
          createdAt: AT,
          publishedAt: null,
          unpublishedAt: null,
          body: options.body ?? MARKDOWN,
        },
      ],
    }),
  )
  return root
}

/** That archive, opened the way a restore opens one. */
export async function markdownArchive(
  options: { slug?: string | null; body?: string } = {},
): Promise<ArchiveReader> {
  return openReader(writeMarkdownArchive(options))
}
