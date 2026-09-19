import { describe, expect, it } from 'vitest'
import { createApi } from '../../src/api/client.js'
import { folders, resolveFolder } from '../../src/commands/folders.js'
import { run, type Context } from '../../src/main.js'
import { fakeApi, type Route } from '../helpers/fake-api.js'
import { fakeIo, stderrOf, stdoutOf } from '../helpers/fake-io.js'

const env = {
  QUILLET_API_URL: 'https://cms.test',
  QUILLET_PROJECT: 'acme',
  QUILLET_MANAGEMENT_KEY: 'qk_1:qs_1',
}

const folder = (id: string, name: string, parentId: string | null) => ({
  id,
  name,
  parentId,
  createdBy: 'u1',
  createdAt: '2026-01-31T12:00:00.000Z',
  updatedAt: '2026-01-31T12:00:00.000Z',
})
const docs = folder('f1', 'docs', null)
const images = folder('f2', 'images', 'f1')
const brand = folder('f3', 'brand', null)
const all = [docs, images, brand]
const listing: Record<string, Route> = {
  'GET /api/v1/projects/acme/folders': () => [200, { items: all }],
}

describe('folders list', () => {
  it('draws the tree, two spaces per level', async () => {
    const api = fakeApi(listing)
    const io = fakeIo({ env, fetch: api.fetch })
    expect(await run(['folders', 'list'], io, [folders])).toBe(0)
    expect(stdoutOf(io)).toBe(['brand  (f3)', 'docs  (f1)', '  images  (f2)'].join('\n') + '\n')
    expect(api.calls.map((c) => [c.method, c.path])).toEqual([
      ['GET', '/api/v1/projects/acme/folders'],
    ])
  })
  it('says so when there are none', async () => {
    const io = fakeIo({
      env,
      fetch: fakeApi({ 'GET /api/v1/projects/acme/folders': () => [200, { items: [] }] }).fetch,
    })
    expect(await run(['folders', 'list'], io, [folders])).toBe(0)
    expect(stdoutOf(io)).toBe('(none)\n')
  })
  it('answers --json with the array and nothing else', async () => {
    const io = fakeIo({ env, fetch: fakeApi(listing).fetch })
    expect(await run(['folders', 'list', '--json'], io, [folders])).toBe(0)
    expect(JSON.parse(stdoutOf(io))).toEqual(all)
    expect(stderrOf(io)).toBe('')
  })
  it('exits 4 when the credential is refused', async () => {
    const io = fakeIo({
      env,
      fetch: fakeApi({
        'GET /api/v1/projects/acme/folders': () => [
          401,
          { error: 'unauthorized', message: 'Invalid API key.' },
        ],
      }).fetch,
    })
    expect(await run(['folders', 'list'], io, [folders])).toBe(4)
    expect(stderrOf(io)).toBe('Invalid API key.\n')
  })
})

describe('folders create', () => {
  const routes: Record<string, Route> = {
    ...listing,
    'POST /api/v1/projects/acme/folders': () => [201, folder('f4', 'logos', 'f2')],
  }
  it('creates at the root without reading the listing', async () => {
    const api = fakeApi(routes)
    const io = fakeIo({ env, fetch: api.fetch })
    expect(await run(['folders', 'create', 'logos'], io, [folders])).toBe(0)
    expect(api.calls.map((c) => [c.method, c.path])).toEqual([
      ['POST', '/api/v1/projects/acme/folders'],
    ])
    expect(api.calls[0].body).toEqual({ name: 'logos', parentId: null })
    expect(stdoutOf(io)).toBe('Created folder logos.\n')
  })
  it('resolves a --parent name path and names the new folder by its path', async () => {
    const api = fakeApi(routes)
    const io = fakeIo({ env, fetch: api.fetch })
    const argv = ['folders', 'create', 'logos', '--parent', 'docs/images']
    expect(await run(argv, io, [folders])).toBe(0)
    expect(api.calls.map((c) => c.method)).toEqual(['GET', 'POST'])
    expect(api.calls[1].body).toEqual({ name: 'logos', parentId: 'f2' })
    expect(stdoutOf(io)).toBe('Created folder docs/images/logos.\n')
  })
  it('takes a --parent that is already an id', async () => {
    const api = fakeApi(routes)
    const io = fakeIo({ env, fetch: api.fetch })
    expect(await run(['folders', 'create', 'logos', '--parent', 'f2'], io, [folders])).toBe(0)
    expect(api.calls[1].body).toEqual({ name: 'logos', parentId: 'f2' })
  })
  it('names the missing segment of a --parent path, exit 2', async () => {
    const api = fakeApi(routes)
    const io = fakeIo({ env, fetch: api.fetch })
    const argv = ['folders', 'create', 'logos', '--parent', 'docs/photos']
    expect(await run(argv, io, [folders])).toBe(2)
    expect(api.calls.map((c) => c.method)).toEqual(['GET'])
    expect(stderrOf(io)).toContain('No folder named "photos" in "docs/photos".')
  })
  it('answers --json with the view and nothing else', async () => {
    const io = fakeIo({ env, fetch: fakeApi(routes).fetch })
    expect(await run(['folders', 'create', 'logos', '--json'], io, [folders])).toBe(0)
    expect(JSON.parse(stdoutOf(io))).toEqual(folder('f4', 'logos', 'f2'))
    expect(stderrOf(io)).toBe('')
  })
})

describe('folders rename', () => {
  it('patches the name', async () => {
    const api = fakeApi({
      'PATCH /api/v1/projects/acme/folders/f2': () => [200, folder('f2', 'pictures', 'f1')],
    })
    const io = fakeIo({ env, fetch: api.fetch })
    expect(await run(['folders', 'rename', 'f2', 'pictures'], io, [folders])).toBe(0)
    expect(api.calls[0]).toMatchObject({
      method: 'PATCH',
      path: '/api/v1/projects/acme/folders/f2',
      body: { name: 'pictures' },
    })
    expect(stdoutOf(io)).toBe('Renamed folder to pictures.\n')
  })
})

describe('folders delete', () => {
  const routes: Record<string, Route> = {
    ...listing,
    'DELETE /api/v1/projects/acme/folders/f2': () => [204],
  }
  it('asks by path, then deletes', async () => {
    const api = fakeApi(routes)
    const io = fakeIo({ env, isTTY: true, confirms: [true], fetch: api.fetch })
    expect(await run(['folders', 'delete', 'f2'], io, [folders])).toBe(0)
    expect(io.prompts).toEqual(['Delete folder docs/images?'])
    expect(api.calls.map((c) => [c.method, c.path])).toEqual([
      ['GET', '/api/v1/projects/acme/folders'],
      ['DELETE', '/api/v1/projects/acme/folders/f2'],
    ])
    expect(stdoutOf(io)).toBe('Deleted folder images.\n')
  })
  it('does nothing when the answer is no', async () => {
    const api = fakeApi(routes)
    // NO_COLOR, so the refusal can be compared as the sentence it is.
    const io = fakeIo({
      env: { ...env, NO_COLOR: '1' },
      isTTY: true,
      confirms: [false],
      fetch: api.fetch,
    })
    expect(await run(['folders', 'delete', 'f2'], io, [folders])).toBe(1)
    expect(stderrOf(io)).toBe('Cancelled.\n')
    expect(api.calls.map((c) => c.method)).toEqual(['GET'])
  })
  it('refuses without a terminal, exit 2', async () => {
    const api = fakeApi(routes)
    const io = fakeIo({ env, fetch: api.fetch })
    expect(await run(['folders', 'delete', 'f2'], io, [folders])).toBe(2)
    expect(api.calls.map((c) => c.method)).toEqual(['GET'])
    expect(stderrOf(io)).toContain('--yes')
  })
  it('says so when no folder has that id, exit 2', async () => {
    const io = fakeIo({ env, fetch: fakeApi(routes).fetch })
    expect(await run(['folders', 'delete', 'f9', '--yes'], io, [folders])).toBe(2)
    expect(stderrOf(io)).toContain('"f9"')
  })
  it('answers --json with the id and nothing else', async () => {
    const io = fakeIo({ env, fetch: fakeApi(routes).fetch })
    expect(await run(['folders', 'delete', 'f2', '--yes', '--json'], io, [folders])).toBe(0)
    expect(JSON.parse(stdoutOf(io))).toEqual({ id: 'f2' })
    expect(stderrOf(io)).toBe('')
  })
})

describe('resolveFolder', () => {
  // The contract `assets upload --folder` calls after this lane merges.
  const ctxOf = (fetch: typeof globalThis.fetch) =>
    ({
      api: () =>
        createApi({
          apiUrl: 'https://cms.test',
          credential: { keyId: 'qk_1', secret: 'qs_1' },
          fetch,
          version: '0.1.0',
        }),
      project: () => 'acme',
    }) as unknown as Context
  it('passes an id through and walks a path', async () => {
    const ctx = ctxOf(fakeApi(listing).fetch)
    expect(await resolveFolder(ctx, 'f2')).toBe('f2')
    expect(await resolveFolder(ctx, 'docs/images')).toBe('f2')
    expect(await resolveFolder(ctx, 'brand')).toBe('f3')
  })
  it('refuses a path with a missing segment', async () => {
    const ctx = ctxOf(fakeApi(listing).fetch)
    await expect(resolveFolder(ctx, 'docs/photos')).rejects.toThrow(
      'No folder named "photos" in "docs/photos".',
    )
  })
})
