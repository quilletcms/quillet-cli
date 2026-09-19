import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createApi } from '../../src/api/client.js'
import { MAX_DIFF_DOCUMENTS, diff } from '../../src/sync/diff.js'
import { contentHash } from '../../src/sync/layout.js'
import { lockKey, type Lock } from '../../src/sync/lock.js'
import { fakeApi, type Answer } from '../helpers/fake-api.js'
import type { RemoteEntry } from './helpers/classify-mirror.js'
import { answerDiff } from './helpers/fake-cms.js'

const DIFF = 'POST /api/v1/projects/acme/envs/main/sync/diff'
const scope = [{ prefix: 'docs/' }]

/** The server's side, declared as rows; the verdicts come from the CMS's own rule. */
const remote = (rows: Array<[string, unknown, number]>): RemoteEntry[] =>
  rows.map(([key, content, version]) => ({
    key,
    locale: 'en-US',
    version,
    hash: contentHash(content),
  }))

function client(rows: RemoteEntry[]) {
  const fake = fakeApi({ [DIFF]: ({ body }): Answer => [200, answerDiff(body, rows)] })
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

function workingCopy(files: Record<string, string>) {
  const dir = join(mkdtempSync(join(tmpdir(), 'quillet-diff-')), 'content')
  for (const [rel, text] of Object.entries(files)) {
    const path = join(dir, rel)
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, text)
  }
  return dir
}

describe('diff', () => {
  it('sends only the files that exist, with what the lock knows about each', async () => {
    const dir = workingCopy({
      'docs/intro.en-US.md': '# Changed',
      'docs/hero.en-US.json': '{"title":"T"}',
      'docs/notes.txt': 'stray',
      'blog/p.en-US.md': 'elsewhere',
    })
    const lock: Lock = {
      [lockKey('docs/intro', 'en-US')]: { version: 3, hash: contentHash('# Hi') },
      // Outside the scope: never sent, never reported.
      [lockKey('blog/p', 'en-US')]: { version: 1, hash: contentHash('elsewhere') },
    }
    const { api, calls } = client(remote([['docs/intro', '# Hi', 3]]))
    const report = await diff(api, 'acme', 'main', dir, scope, lock)

    expect(calls[0].body).toEqual({
      scope,
      documents: [
        { key: 'docs/hero', locale: 'en-US', hash: contentHash({ title: 'T' }) },
        {
          key: 'docs/intro',
          locale: 'en-US',
          hash: contentHash('# Changed'),
          lockHash: contentHash('# Hi'),
          lockVersion: 3,
        },
      ],
    })
    expect(report.entries.map((e) => [e.key, e.status])).toEqual([
      ['docs/hero', 'new-local'],
      ['docs/intro', 'local-change'],
    ])
    expect(report.entries[1].localHash).toBe(contentHash('# Changed'))
    expect(report.entries[1].lock).toEqual({ version: 3, hash: contentHash('# Hi') })
    expect(report.ignored).toEqual([
      join(dir, 'blog', 'p.en-US.md'),
      join(dir, 'docs', 'notes.txt'),
    ])
    expect(report.counts['local-change']).toBe(1)
    expect(report.counts['new-local']).toBe(1)
  })

  it('reads a deleted file as missing-local, which needs the lock entry to be left out', async () => {
    const dir = workingCopy({ 'docs/intro.en-US.md': '# Hi' })
    // The file was synced and then deleted. The API answers `missing-local` only for a
    // document the request did not mention, so the lock entry must not be sent.
    rmSync(join(dir, 'docs', 'intro.en-US.md'))
    const lock: Lock = {
      [lockKey('docs/intro', 'en-US')]: { version: 3, hash: contentHash('# Hi') },
    }
    const { api, calls } = client(remote([['docs/intro', '# Hi', 3]]))
    const report = await diff(api, 'acme', 'main', dir, scope, lock)
    expect(calls[0].body).toEqual({ scope, documents: [] })
    expect(report.entries).toEqual([
      {
        key: 'docs/intro',
        locale: 'en-US',
        status: 'missing-local',
        localHash: null,
        remoteVersion: 3,
        remoteHash: contentHash('# Hi'),
        lock: { version: 3, hash: contentHash('# Hi') },
        metaChanged: false,
      },
    ])
    expect(report.counts['missing-local']).toBe(1)
  })

  it('reads a document this checkout never managed as remote-new, not as a deletion', async () => {
    const dir = workingCopy({})
    const { api } = client(remote([['docs/somebody-elses', '# Theirs', 1]]))
    const report = await diff(api, 'acme', 'main', dir, scope, {})
    expect(report.entries.map((e) => [e.key, e.status])).toEqual([
      ['docs/somebody-elses', 'remote-new'],
    ])
    expect(report.counts['remote-new']).toBe(1)
    expect(report.counts['missing-local']).toBe(0)
  })

  it('gets every other verdict from the same rule the API uses', async () => {
    const dir = workingCopy({
      'docs/same.en-US.md': '# Same',
      'docs/theirs.en-US.md': '# Base',
      'docs/clash.en-US.md': '# Mine',
      'docs/unsynced.en-US.md': '# Mine',
    })
    const lock: Lock = {
      [lockKey('docs/same', 'en-US')]: { version: 1, hash: contentHash('# Same') },
      [lockKey('docs/theirs', 'en-US')]: { version: 1, hash: contentHash('# Base') },
      [lockKey('docs/clash', 'en-US')]: { version: 1, hash: contentHash('# Base') },
    }
    const { api } = client(
      remote([
        ['docs/same', '# Same', 1],
        ['docs/theirs', '# Theirs', 2],
        ['docs/clash', '# Theirs', 2],
        // Present on both sides and never synced: the CMS calls that a conflict.
        ['docs/unsynced', '# Theirs', 1],
      ]),
    )
    const report = await diff(api, 'acme', 'main', dir, scope, lock)
    expect(report.entries.map((e) => [e.key, e.status])).toEqual([
      ['docs/clash', 'conflict'],
      ['docs/same', 'unchanged'],
      ['docs/theirs', 'remote-change'],
      ['docs/unsynced', 'conflict'],
    ])
    expect(report.counts).toEqual({
      unchanged: 1,
      'local-change': 0,
      'remote-change': 1,
      conflict: 2,
      'new-local': 0,
      'missing-local': 0,
      'remote-new': 0,
    })
  })

  it('reports a sidecar that differs from the lock, which the body hash cannot see', async () => {
    const dir = workingCopy({
      'docs/intro.en-US.md': '# Hi',
      'docs/intro.en-US.meta.json': '{"title":"New title"}',
      'docs/plain.en-US.md': '# Plain',
    })
    const lock: Lock = {
      [lockKey('docs/intro', 'en-US')]: {
        version: 3,
        hash: contentHash('# Hi'),
        meta: { title: 'Old title' },
      },
      [lockKey('docs/plain', 'en-US')]: { version: 1, hash: contentHash('# Plain') },
    }
    const { api } = client(
      remote([
        ['docs/intro', '# Hi', 3],
        ['docs/plain', '# Plain', 1],
      ]),
    )
    const report = await diff(api, 'acme', 'main', dir, scope, lock)
    const intro = report.entries.find((e) => e.key === 'docs/intro')
    expect(intro?.status).toBe('unchanged')
    expect(intro?.metaChanged).toBe(true)
    expect(report.entries.find((e) => e.key === 'docs/plain')?.metaChanged).toBe(false)
  })

  it('does not call a first sidecar a change when the lock has never seen the document', async () => {
    const dir = workingCopy({
      'docs/intro.en-US.md': '# Hi',
      'docs/intro.en-US.meta.json': '{"title":"Mine"}',
    })
    // No lock at all, and the body matches the server: the CMS calls that `unchanged`.
    const { api } = client(remote([['docs/intro', '# Hi', 3]]))
    const report = await diff(api, 'acme', 'main', dir, scope, {})
    expect(report.entries.map((e) => [e.key, e.status, e.metaChanged])).toEqual([
      ['docs/intro', 'unchanged', false],
    ])
  })

  it('treats a default spelled out and a default left out as the same sidecar', async () => {
    const dir = workingCopy({
      'docs/intro.en-US.md': '# Hi',
      'docs/intro.en-US.meta.json': '{"title":"Same","tags":[],"searchable":null}',
    })
    const lock: Lock = {
      [lockKey('docs/intro', 'en-US')]: {
        version: 3,
        hash: contentHash('# Hi'),
        meta: { title: 'Same' },
      },
    }
    const { api } = client(remote([['docs/intro', '# Hi', 3]]))
    const report = await diff(api, 'acme', 'main', dir, scope, lock)
    expect(report.entries[0].metaChanged).toBe(false)
  })

  it('sees a field removed from a sidecar as a change', async () => {
    const dir = workingCopy({
      'docs/intro.en-US.md': '# Hi',
      'docs/intro.en-US.meta.json': '{"order":2}',
    })
    const lock: Lock = {
      [lockKey('docs/intro', 'en-US')]: {
        version: 3,
        hash: contentHash('# Hi'),
        meta: { title: 'Going away', order: 2 },
      },
    }
    const { api } = client(remote([['docs/intro', '# Hi', 3]]))
    const report = await diff(api, 'acme', 'main', dir, scope, lock)
    expect(report.entries[0].metaChanged).toBe(true)
  })

  it('does not call a deleted document a sidecar change', async () => {
    const dir = workingCopy({})
    const lock: Lock = {
      [lockKey('docs/gone', 'en-US')]: {
        version: 1,
        hash: contentHash('# Gone'),
        meta: { title: 'Had one' },
      },
    }
    const { api } = client(remote([['docs/gone', '# Gone', 1]]))
    const report = await diff(api, 'acme', 'main', dir, scope, lock)
    expect(report.entries.map((e) => [e.status, e.metaChanged])).toEqual([['missing-local', false]])
  })

  it('refuses a scope wider than the CMS compares, before sending anything', async () => {
    const files: Record<string, string> = {}
    for (let i = 0; i <= MAX_DIFF_DOCUMENTS; i++) files[`docs/p${i}.en-US.md`] = `# ${i}`
    const dir = workingCopy(files)
    const { api, calls } = client([])
    await expect(diff(api, 'acme', 'main', dir, scope, {})).rejects.toThrow(
      `holds ${MAX_DIFF_DOCUMENTS + 1} documents and Quillet compares at most ${MAX_DIFF_DOCUMENTS}`,
    )
    await expect(diff(api, 'acme', 'main', dir, scope, {})).rejects.toThrow(/Narrow the sync scope/)
    expect(calls).toHaveLength(0)
  })

  it('refuses what the API refuses', async () => {
    const dir = workingCopy({})
    const fake = fakeApi({
      [DIFF]: (): Answer => [403, { error: 'forbidden', message: 'Not allowed here.' }],
    })
    const api = createApi({
      apiUrl: 'https://cms.test',
      credential: { keyId: 'qk_test', secret: 'qs_test_secret' },
      fetch: fake.fetch,
      version: '0.1.0',
    })
    await expect(diff(api, 'acme', 'main', dir, scope, {})).rejects.toThrow('Not allowed here.')
  })
})
