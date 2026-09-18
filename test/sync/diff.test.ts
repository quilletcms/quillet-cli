import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createApi } from '../../src/api/client.js'
import { diff } from '../../src/sync/diff.js'
import { contentHash } from '../../src/sync/layout.js'
import { lockKey, type Lock } from '../../src/sync/lock.js'
import { fakeApi } from '../helpers/fake-api.js'

const DIFF = 'POST /api/v1/projects/acme/envs/main/sync/diff'
const scope = [{ prefix: 'docs/' }]

/**
 * `docs/intro` (md, in the lock), `docs/hero` (json, new locally), `docs/gone`
 * (in the lock, no file left), plus a stray and a document outside the scope.
 */
function workingCopy() {
  const dir = join(mkdtempSync(join(tmpdir(), 'quillet-diff-')), 'content')
  mkdirSync(join(dir, 'docs'), { recursive: true })
  mkdirSync(join(dir, 'blog'), { recursive: true })
  writeFileSync(join(dir, 'docs', 'intro.en-US.md'), '# Hi')
  writeFileSync(join(dir, 'docs', 'hero.en-US.json'), '{"title":"T"}')
  writeFileSync(join(dir, 'docs', 'notes.txt'), 'stray')
  writeFileSync(join(dir, 'blog', 'p.en-US.md'), 'elsewhere')
  const lock: Lock = {
    [lockKey('docs/intro', 'en-US')]: { version: 3, hash: contentHash('# Hi') },
    [lockKey('docs/gone', 'en-US')]: { version: 2, hash: 'c'.repeat(64) },
    // Outside the scope: never sent, never reported.
    [lockKey('blog/p', 'en-US')]: { version: 1, hash: 'd'.repeat(64) },
  }
  return { dir, lock }
}

const api = (routes: Record<string, () => [number, unknown]>) => {
  const fake = fakeApi(routes)
  return {
    api: createApi({
      apiUrl: 'https://cms.test',
      credential: { keyId: 'qk_test', secret: 'qs_test_secret' },
      fetch: fake.fetch,
      version: '0.1.0',
    }),
    calls: fake.calls,
  }
}

describe('diff', () => {
  it('sends every in-scope document with its hash and what the lock knows', async () => {
    const { dir, lock } = workingCopy()
    const { api: client, calls } = api({
      [DIFF]: () => [
        200,
        {
          results: [
            {
              key: 'docs/intro',
              locale: 'en-US',
              status: 'local-change',
              remoteVersion: 3,
              remoteHash: contentHash('# Hi'),
            },
            {
              key: 'docs/hero',
              locale: 'en-US',
              status: 'new-local',
              remoteVersion: null,
              remoteHash: null,
            },
            {
              key: 'docs/gone',
              locale: 'en-US',
              status: 'missing-local',
              remoteVersion: 2,
              remoteHash: 'c'.repeat(64),
            },
          ],
        },
      ],
    })
    const report = await diff(client, 'acme', 'main', dir, scope, lock)

    expect(calls[0].body).toEqual({
      scope,
      documents: [
        // Sorted by key then locale, so two runs of the same checkout send the same body.
        {
          key: 'docs/gone',
          locale: 'en-US',
          hash: 'c'.repeat(64),
          lockHash: 'c'.repeat(64),
          lockVersion: 2,
        },
        { key: 'docs/hero', locale: 'en-US', hash: contentHash({ title: 'T' }) },
        {
          key: 'docs/intro',
          locale: 'en-US',
          hash: contentHash('# Hi'),
          lockHash: contentHash('# Hi'),
          lockVersion: 3,
        },
      ],
    })

    expect(report.entries).toEqual([
      {
        key: 'docs/gone',
        locale: 'en-US',
        status: 'missing-local',
        localHash: null,
        remoteVersion: 2,
        remoteHash: 'c'.repeat(64),
        lock: { version: 2, hash: 'c'.repeat(64) },
      },
      {
        key: 'docs/hero',
        locale: 'en-US',
        status: 'new-local',
        localHash: contentHash({ title: 'T' }),
        remoteVersion: null,
        remoteHash: null,
        lock: null,
      },
      {
        key: 'docs/intro',
        locale: 'en-US',
        status: 'local-change',
        localHash: contentHash('# Hi'),
        remoteVersion: 3,
        remoteHash: contentHash('# Hi'),
        lock: { version: 3, hash: contentHash('# Hi') },
      },
    ])
    expect(report.ignored).toEqual([
      join(dir, 'blog', 'p.en-US.md'),
      join(dir, 'docs', 'notes.txt'),
    ])
    expect(report.counts).toEqual({
      unchanged: 0,
      'local-change': 1,
      'remote-change': 0,
      conflict: 0,
      'new-local': 1,
      'missing-local': 1,
    })
  })

  it('counts every verdict the server answered', async () => {
    const { dir, lock } = workingCopy()
    const verdicts = [
      'unchanged',
      'local-change',
      'remote-change',
      'conflict',
      'new-local',
      'missing-local',
    ] as const
    const { api: client } = api({
      [DIFF]: () => [
        200,
        {
          results: verdicts.map((status, i) => ({
            key: `docs/d${i}`,
            locale: 'en-US',
            status,
            remoteVersion: i,
            remoteHash: null,
          })),
        },
      ],
    })
    const report = await diff(client, 'acme', 'main', dir, scope, lock)
    expect(report.counts).toEqual({
      unchanged: 1,
      'local-change': 1,
      'remote-change': 1,
      conflict: 1,
      'new-local': 1,
      'missing-local': 1,
    })
    // A document the server named that the working copy does not hold has no local hash.
    expect(report.entries.every((e) => e.localHash === null)).toBe(true)
  })

  it('refuses what the API refuses', async () => {
    const { dir, lock } = workingCopy()
    const { api: client } = api({
      [DIFF]: () => [403, { error: 'forbidden', message: 'Not allowed here.' }],
    })
    await expect(diff(client, 'acme', 'main', dir, scope, lock)).rejects.toThrow(
      'Not allowed here.',
    )
  })
})
