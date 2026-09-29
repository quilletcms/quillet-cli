import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { assets, formatSize } from '../../src/commands/assets.js'
import { run } from '../../src/main.js'
import { fakeApi } from '../helpers/fake-api.js'
import { fakeIo, stderrOf, stdoutOf } from '../helpers/fake-io.js'

const env = {
  QUILLET_API_URL: 'https://cms.test',
  QUILLET_PROJECT: 'acme',
  QUILLET_MANAGEMENT_KEY: 'qk_1:qs_1',
}

const BYTES = new Uint8Array([0x50, 0x4e, 0x47, 0x0d])

/** `docs` holding `images`, so `--folder docs/images` has two levels to walk. */
const FOLDERS = [
  { id: 'f1', name: 'docs', parentId: null },
  { id: 'f2', name: 'images', parentId: 'f1' },
].map((f) => ({
  ...f,
  createdBy: 'u1',
  createdAt: '2026-01-31T12:00:00.000Z',
  updatedAt: '2026-01-31T12:00:00.000Z',
}))
const SHA = createHash('sha256').update(BYTES).digest('hex')

const asset = (id: string, over = {}) => ({
  id,
  name: 'hero.png',
  mime: 'image/png',
  size: 1258291,
  sha256: SHA,
  width: 1200,
  height: 800,
  animated: false,
  alt: null,
  visibility: 'public',
  folderId: null,
  url: 'https://cms.test/files/hero.png',
  variants: null,
  createdBy: 'user:1',
  createdAt: '2026-09-18T12:00:00.000Z',
  updatedAt: '2026-09-18T12:00:00.000Z',
  ...over,
})

const usage = { bytes: 1258291, quotaBytes: 1073741824 }

describe('formatSize', () => {
  it('reads as a size', () => {
    expect(formatSize(400)).toBe('400 B')
    expect(formatSize(1258291)).toBe('1.2 MB')
    expect(formatSize(1073741824)).toBe('1.0 GB')
  })
})

describe('assets list', () => {
  it('pages, filters, prints columns and puts the usage on stderr', async () => {
    const seen: URL[] = []
    const pages = [
      { items: [asset('a1')], nextCursor: 'c1', usage },
      {
        items: [asset('a2', { visibility: 'private', width: null, height: null })],
        nextCursor: null,
        usage,
      },
    ]
    let n = 0
    const { fetch } = fakeApi({
      'GET /api/v1/projects/acme/assets': ({ url }) => {
        seen.push(url)
        return [200, pages[n++]]
      },
    })
    const io = fakeIo({ env, fetch })
    expect(
      await run(
        [
          'assets',
          'list',
          '--q',
          'hero',
          '--mime',
          'image/png',
          '--mime',
          'image/*',
          '--folder',
          'root',
        ],
        io,
        [assets],
      ),
    ).toBe(0)
    expect(seen).toHaveLength(2)
    expect(seen[0].searchParams.get('q')).toBe('hero')
    expect(seen[0].searchParams.getAll('mime')).toEqual(['image/png', 'image/*'])
    expect(seen[0].searchParams.get('folder')).toBe('root')
    expect(seen[1].searchParams.get('cursor')).toBe('c1')
    expect(stdoutOf(io)).toBe(
      'ID  NAME      MIME       SIZE    VISIBILITY  DIMENSIONS  CREATED\n' +
        'a1  hero.png  image/png  1.2 MB  public      1200×800    2026-09-18T12:00:00Z\n' +
        'a2  hero.png  image/png  1.2 MB  private                 2026-09-18T12:00:00Z\n',
    )
    expect(stderrOf(io)).toBe('2 files, 1.2 MB of 1.0 GB\n')
  })
  it('--json prints the items and leaves stderr alone', async () => {
    const { fetch } = fakeApi({
      'GET /api/v1/projects/acme/assets': () => [
        200,
        { items: [asset('a1')], nextCursor: null, usage },
      ],
    })
    const io = fakeIo({ env, fetch })
    expect(await run(['assets', 'list', '--json'], io, [assets])).toBe(0)
    expect(JSON.parse(stdoutOf(io))).toHaveLength(1)
    expect(stderrOf(io)).toBe('')
  })
  it('a refused credential exits 4', async () => {
    const { fetch } = fakeApi({
      'GET /api/v1/projects/acme/assets': () => [
        401,
        { error: 'unauthorized', message: 'That key was refused.' },
      ],
    })
    const io = fakeIo({ env, fetch })
    expect(await run(['assets', 'list'], io, [assets])).toBe(4)
    expect(stderrOf(io)).toBe('That key was refused.\n')
  })
})

describe('assets show', () => {
  it('prints a block with the URL, and the view under --json', async () => {
    const { fetch } = fakeApi({ 'GET /api/v1/projects/acme/assets/a1': () => [200, asset('a1')] })
    const io = fakeIo({ env, fetch })
    expect(await run(['assets', 'show', 'a1'], io, [assets])).toBe(0)
    expect(stdoutOf(io)).toContain('url:')
    expect(stdoutOf(io)).toContain('https://cms.test/files/hero.png')
    expect(stdoutOf(io)).toContain('size:        1.2 MB')
    const j = fakeIo({ env, fetch })
    expect(await run(['assets', 'show', 'a1', '--json'], j, [assets])).toBe(0)
    expect(JSON.parse(stdoutOf(j)).id).toBe('a1')
    expect(stderrOf(j)).toBe('')
  })
})

describe('assets upload', () => {
  it('sends one multipart request per file with the four parts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'quillet-upload-'))
    writeFileSync(join(dir, 'hero.png'), Buffer.from(BYTES))
    writeFileSync(join(dir, 'side.png'), Buffer.from(BYTES))
    const { fetch, calls } = fakeApi({
      'POST /api/v1/projects/acme/assets': () => [201, asset('a1')],
      'GET /api/v1/projects/acme/folders': () => [200, { items: FOLDERS }],
    })
    const io = fakeIo({ env, fetch })
    expect(
      await run(
        [
          'assets',
          'upload',
          join(dir, 'hero.png'),
          join(dir, 'side.png'),
          '--private',
          '--alt',
          'A hero',
          '--folder',
          'f1',
        ],
        io,
        [assets],
      ),
    ).toBe(0)
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(2)
    const posts = calls.filter((c) => c.method === 'POST')
    expect(posts[0].headers.get('content-type')).toContain('multipart/form-data')
    const form = posts[0].body as FormData
    expect(form.get('alt')).toBe('A hero')
    expect(form.get('visibility')).toBe('private')
    expect(form.get('folder')).toBe('f1')
    const file = form.get('file') as File
    expect(file.name).toBe('hero.png')
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(BYTES)
    expect((posts[1].body as FormData).get('file')).toBeInstanceOf(File)
    expect(stdoutOf(io)).toBe(
      'Uploaded hero.png as a1 (1.2 MB).\nUploaded hero.png as a1 (1.2 MB).\n',
    )
  })
  it('takes --folder as a two-level name path, and refuses a name that is not there', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'quillet-upload-'))
    writeFileSync(join(dir, 'hero.png'), Buffer.from(BYTES))
    const routes = {
      'POST /api/v1/projects/acme/assets': () => [201, asset('a1')] as [number, unknown],
      'GET /api/v1/projects/acme/folders': () => [200, { items: FOLDERS }] as [number, unknown],
    }
    const { fetch, calls } = fakeApi(routes)
    const io = fakeIo({ env, fetch })
    const argv = ['assets', 'upload', join(dir, 'hero.png'), '--folder', 'docs/images']
    expect(await run(argv, io, [assets])).toBe(0)
    const post = calls.find((c) => c.method === 'POST')
    // The name path is resolved to the folder's id before the bytes go out.
    expect((post?.body as FormData).get('folder')).toBe('f2')

    const missing = fakeApi(routes)
    const shell = fakeIo({ env, fetch: missing.fetch })
    const wrong = ['assets', 'upload', join(dir, 'hero.png'), '--folder', 'docs/gone']
    expect(await run(wrong, shell, [assets])).toBe(2)
    expect(stderrOf(shell)).toContain('No folder named "gone"')
    // Nothing was uploaded: the folder is read before the first file is sent.
    expect(missing.calls.filter((c) => c.method === 'POST')).toEqual([])
  })

  it('sends nothing but the file when no flag asks for more, and answers JSON with the views', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'quillet-upload-'))
    writeFileSync(join(dir, 'hero.png'), Buffer.from(BYTES))
    const { fetch, calls } = fakeApi({
      'POST /api/v1/projects/acme/assets': () => [200, asset('a1')],
    })
    const io = fakeIo({ env, fetch })
    expect(await run(['assets', 'upload', join(dir, 'hero.png'), '--json'], io, [assets])).toBe(0)
    const form = calls[0].body as FormData
    expect([...form.keys()]).toEqual(['file'])
    expect(JSON.parse(stdoutOf(io))).toHaveLength(1)
    expect(stderrOf(io)).toBe('')
  })
  it('refuses a file that is not there before it reads anything', async () => {
    const { fetch, calls } = fakeApi({})
    const io = fakeIo({ env, fetch })
    expect(await run(['assets', 'upload', '/nowhere/hero.png'], io, [assets])).toBe(2)
    expect(stderrOf(io)).toContain('does not exist')
    expect(calls).toHaveLength(0)
  })
})

describe('assets update', () => {
  it('patches only the fields it was given, and root means no folder', async () => {
    const { fetch, calls } = fakeApi({
      'PATCH /api/v1/projects/acme/assets/a1': () => [200, asset('a1', { name: 'banner.png' })],
    })
    const io = fakeIo({ env, fetch })
    expect(
      await run(['assets', 'update', 'a1', '--name', 'banner.png', '--folder', 'root'], io, [
        assets,
      ]),
    ).toBe(0)
    expect(calls[0].body).toEqual({ name: 'banner.png', folderId: null })
    expect(stdoutOf(io)).toBe('Updated banner.png.\n')
    const nothing = fakeIo({ env, fetch })
    expect(await run(['assets', 'update', 'a1'], nothing, [assets])).toBe(2)
    expect(stderrOf(nothing)).toContain('Nothing to change')
  })
})

describe('assets delete', () => {
  it('confirms by name, and on 409 in_use lists the documents holding it', async () => {
    const { fetch } = fakeApi({
      'GET /api/v1/projects/acme/assets/a1/references': () => [
        200,
        { usedBy: [{ env: 'main', key: 'landing/home', locale: 'en-US', path: 'hero' }] },
      ],
      'GET /api/v1/projects/acme/assets/a1': () => [200, asset('a1')],
      'DELETE /api/v1/projects/acme/assets/a1': () => [
        409,
        { error: 'in_use', message: 'This file is in use.' },
      ],
    })
    const io = fakeIo({ env, fetch })
    expect(await run(['assets', 'delete', 'a1', '--yes'], io, [assets])).toBe(3)
    expect(stderrOf(io)).toBe('This file is in use.\n  landing/home (en-US) at hero\n')
    const tty = fakeIo({ env, fetch, isTTY: true, confirms: [false] })
    expect(await run(['assets', 'delete', 'a1'], tty, [assets])).toBe(1)
    expect(tty.prompts).toEqual(['Delete hero.png?'])
  })
  it('says what it deleted, and answers the id under --json', async () => {
    const { fetch } = fakeApi({
      'GET /api/v1/projects/acme/assets/a1': () => [200, asset('a1')],
      'DELETE /api/v1/projects/acme/assets/a1': () => [204],
    })
    const io = fakeIo({ env, fetch })
    expect(await run(['assets', 'delete', 'a1', '--yes'], io, [assets])).toBe(0)
    expect(stdoutOf(io)).toBe('Deleted hero.png.\n')
    const j = fakeIo({ env, fetch })
    expect(await run(['assets', 'delete', 'a1', '--yes', '--json'], j, [assets])).toBe(0)
    expect(JSON.parse(stdoutOf(j))).toEqual({ id: 'a1' })
  })
})

describe('assets download', () => {
  const routes = (over = {}) => ({
    'GET /api/v1/projects/acme/assets/a1': () => [200, asset('a1', over)] as [number, unknown],
    'GET /files/hero.png': () => [200, BYTES] as [number, unknown],
  })

  it('writes the bytes, checks the hash and says where they went', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'quillet-dl-'))
    const { fetch } = fakeApi(routes())
    const io = fakeIo({ env, fetch, cwd })
    expect(await run(['assets', 'download', 'a1'], io, [assets])).toBe(0)
    const path = join(cwd, 'hero.png')
    expect(new Uint8Array(readFileSync(path))).toEqual(BYTES)
    expect(stdoutOf(io)).toBe(`Downloaded hero.png (1.2 MB) to ${path}.\n`)
  })
  it('--out picks the path and --json answers with the checksum', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'quillet-dl-'))
    const { fetch } = fakeApi(routes())
    const io = fakeIo({ env, fetch, cwd })
    expect(
      await run(['assets', 'download', 'a1', '--out', 'files/x.png', '--json'], io, [assets]),
    ).toBe(0)
    const answer = JSON.parse(stdoutOf(io)) as { id: string; path: string; sha256: string }
    expect(answer.id).toBe('a1')
    expect(answer.sha256).toBe(SHA)
    expect(existsSync(join(cwd, 'files/x.png'))).toBe(true)
    expect(stderrOf(io)).toBe('')
  })
  it('takes only the last segment of the stored name as the default path', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'quillet-dl-'))
    const { fetch } = fakeApi(routes({ name: '../../escaped/hero.png' }))
    const io = fakeIo({ env, fetch, cwd })
    expect(await run(['assets', 'download', 'a1'], io, [assets])).toBe(0)
    expect(existsSync(join(cwd, 'hero.png'))).toBe(true)
    expect(stdoutOf(io)).toContain(`to ${join(cwd, 'hero.png')}.`)
  })

  it('refuses to overwrite without --yes, and keeps nothing when the hash is wrong', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'quillet-dl-'))
    writeFileSync(join(cwd, 'hero.png'), 'mine')
    const { fetch } = fakeApi(routes())
    const io = fakeIo({ env, fetch, cwd })
    expect(await run(['assets', 'download', 'a1'], io, [assets])).toBe(3)
    expect(readFileSync(join(cwd, 'hero.png'), 'utf8')).toBe('mine')

    const other = mkdtempSync(join(tmpdir(), 'quillet-dl-'))
    const wrong = fakeApi(routes({ sha256: 'f'.repeat(64) }))
    const bad = fakeIo({ env, fetch: wrong.fetch, cwd: other })
    expect(await run(['assets', 'download', 'a1'], bad, [assets])).toBe(1)
    expect(stderrOf(bad)).toContain('different checksum')
    expect(existsSync(join(other, 'hero.png'))).toBe(false)
  })

  it('keeps the file it would have replaced when the new bytes do not check out', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'quillet-dl-'))
    writeFileSync(join(cwd, 'hero.png'), 'mine')
    const wrong = fakeApi(routes({ sha256: 'f'.repeat(64) }))
    const io = fakeIo({ env, fetch: wrong.fetch, cwd })
    expect(await run(['assets', 'download', 'a1', '--yes'], io, [assets])).toBe(1)
    expect(readFileSync(join(cwd, 'hero.png'), 'utf8')).toBe('mine')
    expect(readdirSync(cwd)).toEqual(['hero.png'])
  })

  it('leaves neither a partial file nor a truncated one when the connection drops', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'quillet-dl-'))
    writeFileSync(join(cwd, 'hero.png'), 'mine')
    const { fetch: api } = fakeApi(routes())
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input instanceof Request ? input.url : input).endsWith('/files/hero.png')) {
        return api(input, init)
      }
      const dropped = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(BYTES.slice(0, 10))
          controller.error(new Error('socket hang up'))
        },
      })
      return new Response(dropped, { status: 200 })
    }) as typeof globalThis.fetch
    const io = fakeIo({ env, fetch, cwd })
    expect(await run(['assets', 'download', 'a1', '--yes'], io, [assets])).not.toBe(0)
    expect(readFileSync(join(cwd, 'hero.png'), 'utf8')).toBe('mine')
    expect(readdirSync(cwd)).toEqual(['hero.png'])
  })

  it('asks for --out when the stored name has no file name to offer', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'quillet-dl-'))
    const { fetch } = fakeApi(routes({ name: '..' }))
    const io = fakeIo({ env, fetch, cwd })
    expect(await run(['assets', 'download', 'a1', '--yes'], io, [assets])).toBe(2)
    expect(stderrOf(io)).toContain('--out')
  })
})
