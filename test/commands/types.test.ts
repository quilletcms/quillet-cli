import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ETAG_HEADER_PREFIX, types } from '../../src/commands/types.js'
import { run } from '../../src/main.js'
import { fakeApi } from '../helpers/fake-api.js'
import { fakeIo, stderrOf, stdoutOf } from '../helpers/fake-io.js'

const env = {
  QUILLET_API_URL: 'https://cms.test',
  QUILLET_PROJECT: 'acme',
  QUILLET_ENV: 'main',
  QUILLET_MANAGEMENT_KEY: 'qk_1:qs_1',
}
const DECLARATIONS = 'export interface Hero { title: string }\n'
const dir = () => mkdtempSync(join(tmpdir(), 'quillet-types-'))

describe('types', () => {
  it('writes the declarations under the etag header and says what it wrote', async () => {
    const asked: (string | null)[] = []
    const { fetch, calls } = fakeApi({
      'GET /api/v1/projects/acme/envs/main/types': ({ headers }) => {
        asked.push(headers.get('if-none-match'))
        return [200, DECLARATIONS, { etag: 'W/"v3"', 'content-type': 'text/plain' }]
      },
    })
    const cwd = dir()
    const io = fakeIo({ env, fetch, cwd })
    expect(await run(['types'], io, [types])).toBe(0)
    expect(calls[0].path).toBe('/api/v1/projects/acme/envs/main/types')
    expect(asked).toEqual([null])
    const out = join(cwd, 'quillet.d.ts')
    expect(readFileSync(out, 'utf8')).toBe(`${ETAG_HEADER_PREFIX}W/"v3"\n${DECLARATIONS}`)
    expect(stdoutOf(io)).toBe(`wrote ${out}\n`)
    expect(stdoutOf(io) + stderrOf(io)).not.toContain('qs_1')
  })
  it('sends the etag it remembers and leaves the file alone on 304', async () => {
    const asked: (string | null)[] = []
    // Not the table fake: a 304 carries no body at all, which its JSON answer cannot be.
    const notModified: typeof fetch = async (input, init) => {
      const raw = input instanceof Request ? input : new Request(input, init)
      asked.push(raw.headers.get('if-none-match'))
      return new Response(null, { status: 304, headers: { etag: 'W/"v3"' } })
    }
    const cwd = dir()
    const out = join(cwd, 'quillet.d.ts')
    const before = `${ETAG_HEADER_PREFIX}W/"v3"\n${DECLARATIONS}`
    writeFileSync(out, before)
    const io = fakeIo({ env, fetch: notModified, cwd })
    expect(await run(['types'], io, [types])).toBe(0)
    expect(asked).toEqual(['W/"v3"'])
    expect(readFileSync(out, 'utf8')).toBe(before)
    expect(stdoutOf(io)).toBe(`${out} is up to date\n`)
  })
  it('--out picks the file, --draft asks for the drafts, --json says what changed', async () => {
    const drafts: (string | null)[] = []
    const { fetch } = fakeApi({
      'GET /api/v1/projects/acme/envs/main/types': ({ url }) => {
        drafts.push(url.searchParams.get('draft'))
        return [200, DECLARATIONS, { etag: 'W/"v4"', 'content-type': 'text/plain' }]
      },
    })
    const cwd = dir()
    const io = fakeIo({ env, fetch, cwd })
    expect(await run(['types', '--out', 'src/gen/quillet.d.ts', '--draft'], io, [types])).toBe(0)
    expect(drafts).toEqual(['1'])
    const out = join(cwd, 'src/gen/quillet.d.ts')
    expect(readFileSync(out, 'utf8')).toContain('export interface Hero')
    const j = fakeIo({ env, fetch, cwd: dir() })
    expect(await run(['types', '--json'], j, [types])).toBe(0)
    const answer = JSON.parse(stdoutOf(j)) as { out: string; changed: boolean }
    expect(answer.changed).toBe(true)
    expect(answer.out.endsWith('quillet.d.ts')).toBe(true)
    expect(stderrOf(j)).toBe('')
  })
  it('a refused credential exits 4 and writes nothing', async () => {
    const { fetch } = fakeApi({
      'GET /api/v1/projects/acme/envs/main/types': () => [
        401,
        { error: 'unauthorized', message: 'That key was refused.' },
      ],
    })
    const cwd = dir()
    const io = fakeIo({ env, fetch, cwd })
    expect(await run(['types'], io, [types])).toBe(4)
    expect(stderrOf(io)).toBe('That key was refused.\n')
    expect(stdoutOf(io)).toBe('')
    expect(() => readFileSync(join(cwd, 'quillet.d.ts'), 'utf8')).toThrow()
  })
})
