import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createApi } from '../../src/api/client.js'
import { DecisionError } from '../../src/api/errors.js'
import { diff, type DiffEntry, type DiffReport, type Verdict } from '../../src/sync/diff.js'
import { contentHash } from '../../src/sync/layout.js'
import { lockKey, type Lock } from '../../src/sync/lock.js'
import { plan, push, type PushPlan } from '../../src/sync/push.js'
import { fakeApi, type Answer, type Route } from '../helpers/fake-api.js'
import { answerDiff } from './helpers/fake-cms.js'

const BULK = 'POST /api/v1/projects/acme/envs/main/sync/bulk'
const scope = [{ prefix: 'docs/' }]
const hash = (n: string) => n.repeat(64).slice(0, 64)

const entry = (key: string, status: Verdict, over: Partial<DiffEntry> = {}): DiffEntry => ({
  key,
  locale: 'en-US',
  status,
  localHash: null,
  remoteVersion: null,
  remoteHash: null,
  lock: null,
  metaChanged: false,
  ...over,
})

const report = (entries: DiffEntry[]): DiffReport => ({
  entries,
  ignored: [],
  counts: {
    unchanged: 0,
    'local-change': 0,
    'remote-change': 0,
    conflict: 0,
    'new-local': 0,
    'missing-local': 0,
    'remote-new': 0,
  },
})

function workingCopy() {
  const dir = join(mkdtempSync(join(tmpdir(), 'quillet-push-')), 'content')
  mkdirSync(join(dir, 'docs'), { recursive: true })
  writeFileSync(join(dir, 'docs', 'intro.en-US.md'), '# Hi')
  writeFileSync(join(dir, 'docs', 'intro.en-US.meta.json'), '{"title":"Intro","order":2}')
  writeFileSync(join(dir, 'docs', 'hero.en-US.json'), '{"title":"T"}')
  return dir
}

const client = (routes: Record<string, Route>) => {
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

describe('plan', () => {
  it('maps every verdict the way the CMS design table says', () => {
    const dir = workingCopy()
    const entries = [
      entry('docs/intro', 'local-change', { lock: { version: 3, hash: hash('a') } }),
      entry('docs/hero', 'new-local'),
      entry('docs/gone', 'missing-local', { lock: { version: 2, hash: hash('b') } }),
      entry('docs/clash', 'conflict', { lock: { version: 1, hash: hash('c') } }),
      entry('docs/theirs', 'remote-change'),
      entry('docs/same', 'unchanged'),
      // The server's own document, which this checkout has never managed.
      entry('docs/theirs-new', 'remote-new'),
    ]
    const p = plan(report(entries), dir, { allowDelete: false, force: false })
    expect(p.upserts).toEqual([
      {
        key: 'docs/hero',
        locale: 'en-US',
        type: 'json',
        content: { title: 'T' },
        meta: null,
        baseHash: null,
      },
      {
        key: 'docs/intro',
        locale: 'en-US',
        type: 'md',
        content: '# Hi',
        meta: { title: 'Intro', order: 2 },
        baseHash: hash('a'),
      },
    ])
    // Without --allow-delete a document gone from the working copy is left alone.
    expect(p.deletions).toEqual([])
    expect(p.conflicts.map((e) => e.key)).toEqual(['docs/clash'])
    expect(p.skipped.map((e) => e.key).sort()).toEqual([
      'docs/gone',
      'docs/same',
      'docs/theirs',
      'docs/theirs-new',
    ])
  })

  it('never deletes a remote-new document, even with --allow-delete --force', () => {
    const dir = workingCopy()
    const p = plan(report([entry('docs/theirs', 'remote-new')]), dir, {
      allowDelete: true,
      force: true,
    })
    expect(p.deletions).toEqual([])
    expect(p.upserts).toEqual([])
    expect(p.skipped.map((e) => e.key)).toEqual(['docs/theirs'])
  })

  it('sends an unchanged document whose sidecar moved, and skips one whose did not', () => {
    const dir = workingCopy()
    const p = plan(
      report([
        entry('docs/intro', 'unchanged', {
          metaChanged: true,
          lock: { version: 3, hash: hash('a') },
        }),
        entry('docs/hero', 'unchanged', { lock: { version: 1, hash: hash('d') } }),
      ]),
      dir,
      { allowDelete: false, force: false },
    )
    expect(p.upserts.map((u) => [u.key, u.meta, u.baseHash])).toEqual([
      ['docs/intro', { title: 'Intro', order: 2 }, hash('a')],
    ])
    expect(p.skipped.map((e) => e.key)).toEqual(['docs/hero'])
  })

  it('sends the whole metadata state when the sidecar changed, clearing what it dropped', () => {
    const dir = workingCopy()
    // The sidecar now says only `order`; `title` was deleted from it.
    writeFileSync(join(dir, 'docs', 'intro.en-US.meta.json'), '{"order":2}')
    const p = plan(
      report([
        entry('docs/intro', 'unchanged', {
          metaChanged: true,
          lock: { version: 3, hash: hash('a'), meta: { title: 'Going away', order: 2 } },
        }),
      ]),
      dir,
      { allowDelete: false, force: false },
    )
    expect(p.upserts[0].fullMeta).toBe(true)
    expect(p.upserts[0].meta).toEqual({ order: 2 })
    // The lock named no schema, so the upsert claims none either.
    expect(p.upserts[0].lockSchema).toBeNull()

    const bound = plan(
      report([
        entry('docs/intro', 'unchanged', {
          metaChanged: true,
          lock: { version: 3, hash: hash('a'), meta: { schema: 'hero', order: 2 } },
        }),
      ]),
      dir,
      { allowDelete: false, force: false },
    )
    expect(bound.upserts[0].lockSchema).toBe('hero')
  })

  it('leaves the metadata partial when only the body changed', () => {
    const dir = workingCopy()
    const p = plan(
      report([entry('docs/intro', 'local-change', { lock: { version: 3, hash: hash('a') } })]),
      dir,
      { allowDelete: false, force: false },
    )
    // Absent is "leave it as it is": a body push must not wipe a dashboard title.
    expect(p.upserts[0].fullMeta).toBeUndefined()
  })

  it('turns missing-local into a deletion under --allow-delete', () => {
    const dir = workingCopy()
    const entries = [entry('docs/gone', 'missing-local', { lock: { version: 2, hash: hash('b') } })]
    const p = plan(report(entries), dir, { allowDelete: true, force: false })
    expect(p.deletions).toEqual([{ key: 'docs/gone', locale: 'en-US', baseHash: hash('b') }])
    expect(p.skipped).toEqual([])
  })

  it('under --force takes the conflict as an upsert and names no base at all', () => {
    const dir = workingCopy()
    const entries = [
      entry('docs/intro', 'conflict', { lock: { version: 1, hash: hash('c') } }),
      entry('docs/hero', 'local-change', { lock: { version: 4, hash: hash('d') } }),
      entry('docs/gone', 'missing-local', { lock: { version: 2, hash: hash('b') } }),
    ]
    const p = plan(report(entries), dir, { allowDelete: true, force: true })
    expect(p.conflicts).toEqual([])
    // No base at all: `null` would mean "only if the server holds nothing".
    expect(p.upserts.every((u) => !('baseHash' in u))).toBe(true)
    expect(p.deletions).toEqual([{ key: 'docs/gone', locale: 'en-US' }])
    expect('baseHash' in p.deletions[0]).toBe(false)
  })

  it('refuses a document the working copy does not actually hold', () => {
    const dir = workingCopy()
    expect(() =>
      plan(report([entry('docs/ghost', 'new-local')]), dir, {
        allowDelete: false,
        force: false,
      }),
    ).toThrow('docs/ghost')
  })
})

describe('push', () => {
  const planned = (over: Partial<PushPlan> = {}): PushPlan => ({
    upserts: [],
    deletions: [],
    conflicts: [],
    skipped: [],
    ...over,
  })

  it('refuses a plan with conflicts before it asks the API anything', async () => {
    const { api, calls } = client({ [BULK]: () => [200, { results: [] }] })
    const conflicts = [
      entry('docs/clash', 'conflict', { remoteVersion: 7 }),
      entry('docs/other', 'conflict', { remoteVersion: 2 }),
    ]
    await expect(push(api, 'acme', 'main', scope, planned({ conflicts }), {})).rejects.toThrow(
      DecisionError,
    )
    await expect(push(api, 'acme', 'main', scope, planned({ conflicts }), {})).rejects.toThrow(
      /docs\/clash \(en-US\): server is at v7/,
    )
    expect(calls).toEqual([])
  })

  it('sends upserts and deletions in the bulk shape and writes the lock from the answer', async () => {
    const { api, calls } = client({
      [BULK]: () => [
        200,
        {
          results: [
            { key: 'docs/intro', locale: 'en-US', status: 'updated', version: 4 },
            { key: 'docs/hero', locale: 'en-US', status: 'created', version: 1 },
            { key: 'docs/gone', locale: 'en-US', status: 'deleted', version: null },
            { key: 'docs/never', locale: 'en-US', status: 'not-found', version: null },
          ],
        },
      ],
    })
    const before: Lock = {
      [lockKey('docs/intro', 'en-US')]: { version: 3, hash: hash('a') },
      [lockKey('docs/gone', 'en-US')]: { version: 2, hash: hash('b') },
      [lockKey('docs/never', 'en-US')]: { version: 9, hash: hash('e') },
    }
    const outcome = await push(
      api,
      'acme',
      'main',
      scope,
      planned({
        upserts: [
          {
            key: 'docs/intro',
            locale: 'en-US',
            type: 'md',
            content: '# Hi',
            meta: { title: 'Intro', order: 2, tags: ['a'], schema: null, searchable: false },
            baseHash: hash('a'),
          },
          {
            key: 'docs/hero',
            locale: 'en-US',
            type: 'json',
            content: { title: 'T' },
            meta: null,
            baseHash: null,
          },
        ],
        deletions: [
          { key: 'docs/gone', locale: 'en-US', baseHash: hash('b') },
          { key: 'docs/never', locale: 'en-US' },
        ],
      }),
      before,
    )

    expect(calls).toHaveLength(1)
    expect(calls[0].body).toEqual({
      scope,
      documents: [
        {
          key: 'docs/intro',
          locale: 'en-US',
          type: 'md',
          content: '# Hi',
          title: 'Intro',
          order: 2,
          tags: ['a'],
          // No `schema`: the sidecar's `null` is "nothing set", and a body push says
          // nothing about a field it does not set.
          searchable: false,
          baseHash: hash('a'),
        },
        // A new document names `null`: the server must be holding nothing for this key.
        {
          key: 'docs/hero',
          locale: 'en-US',
          type: 'json',
          content: { title: 'T' },
          baseHash: null,
        },
      ],
      deletions: [
        { key: 'docs/gone', locale: 'en-US', baseHash: hash('b') },
        { key: 'docs/never', locale: 'en-US' },
      ],
    })
    expect(outcome.results).toHaveLength(4)
    expect(outcome.lock).toEqual({
      // The sidecar's fields are recorded beside the hash: the CMS hashes only the
      // body, so this is the only record of what the sidecar said at the last sync.
      [lockKey('docs/intro', 'en-US')]: {
        version: 4,
        hash: contentHash('# Hi'),
        meta: { title: 'Intro', order: 2, tags: ['a'], searchable: false },
      },
      [lockKey('docs/hero', 'en-US')]: { version: 1, hash: contentHash({ title: 'T' }) },
    })
    // The lock handed in is never mutated: the caller writes the one that comes back.
    expect(Object.keys(before)).toHaveLength(3)
  })

  it('clears on the server every field the sidecar dropped', async () => {
    let sent: unknown
    const { api } = client({
      [BULK]: ({ body }): Answer => {
        sent = body
        return [
          200,
          { results: [{ key: 'docs/intro', locale: 'en-US', status: 'updated', version: 4 }] },
        ]
      },
    })
    const outcome = await push(
      api,
      'acme',
      'main',
      scope,
      planned({
        upserts: [
          {
            key: 'docs/intro',
            locale: 'en-US',
            type: 'md',
            content: '# Hi',
            meta: { order: 2 },
            fullMeta: true,
            baseHash: hash('a'),
          },
        ],
      }),
      { [lockKey('docs/intro', 'en-US')]: { version: 3, hash: hash('a'), meta: { title: 'Old' } } },
    )
    expect((sent as { documents: unknown[] }).documents[0]).toEqual({
      key: 'docs/intro',
      locale: 'en-US',
      type: 'md',
      content: '# Hi',
      // Everything the sidecar no longer names, at the value that clears it —
      // except `schema`, which neither the sidecar nor the lock ever named.
      title: null,
      order: 2,
      tags: [],
      searchable: null,
      baseHash: hash('a'),
    })
    // The server now matches the sidecar exactly, so the lock recording it is true.
    expect(outcome.lock[lockKey('docs/intro', 'en-US')]).toEqual({
      version: 4,
      hash: contentHash('# Hi'),
      meta: { order: 2 },
    })
  })

  it('a body push never clears a field, whatever the sidecar spells out', async () => {
    let sent: unknown
    const { api } = client({
      [BULK]: ({ body }): Answer => {
        sent = body
        return [
          200,
          { results: [{ key: 'docs/intro', locale: 'en-US', status: 'updated', version: 4 }] },
        ]
      },
    })
    await push(
      api,
      'acme',
      'main',
      scope,
      planned({
        upserts: [
          {
            key: 'docs/intro',
            locale: 'en-US',
            type: 'md',
            content: '# Hi',
            // A sidecar spelling its defaults out. The body moved, the sidecar did
            // not, so none of this is a statement this push is entitled to make —
            // forwarding it would wipe a title set in the dashboard.
            meta: { title: null, order: 0, tags: [], schema: null, searchable: null },
            baseHash: hash('a'),
          },
        ],
      }),
      {},
    )
    expect((sent as { documents: unknown[] }).documents[0]).toEqual({
      key: 'docs/intro',
      locale: 'en-US',
      type: 'md',
      content: '# Hi',
      baseHash: hash('a'),
    })
  })

  it('clears a schema only when the lock says this checkout named one', async () => {
    let sent: unknown
    const { api } = client({
      [BULK]: ({ body }): Answer => {
        sent = body
        return [
          200,
          { results: [{ key: 'docs/intro', locale: 'en-US', status: 'updated', version: 4 }] },
        ]
      },
    })
    const upsert = {
      key: 'docs/intro',
      locale: 'en-US',
      type: 'md' as const,
      content: '# Hi',
      meta: { order: 2 },
      fullMeta: true,
      baseHash: hash('a'),
    }
    await push(api, 'acme', 'main', scope, planned({ upserts: [{ ...upsert }] }), {})
    // Nothing named a schema, so nothing is said about one: `schema: null` on a
    // document the folder or its base binds is a 422 the CLI would have caused.
    expect((sent as { documents: Record<string, unknown>[] }).documents[0]).not.toHaveProperty(
      'schema',
    )
    await push(
      api,
      'acme',
      'main',
      scope,
      planned({ upserts: [{ ...upsert, lockSchema: 'hero' }] }),
      {},
    )
    // The sidecar let go of a schema the lock held: that is a person clearing it.
    expect((sent as { documents: Record<string, unknown>[] }).documents[0].schema).toBeNull()
  })

  it('records an unchanged document too, because the server confirmed its version', async () => {
    const { api } = client({
      [BULK]: () => [
        200,
        { results: [{ key: 'docs/hero', locale: 'en-US', status: 'unchanged', version: 6 }] },
      ],
    })
    const outcome = await push(
      api,
      'acme',
      'main',
      scope,
      planned({
        upserts: [
          {
            key: 'docs/hero',
            locale: 'en-US',
            type: 'json',
            content: { title: 'T' },
            meta: null,
            baseHash: null,
          },
        ],
      }),
      {},
    )
    expect(outcome.lock).toEqual({
      [lockKey('docs/hero', 'en-US')]: { version: 6, hash: contentHash({ title: 'T' }) },
    })
  })

  it('splits 501 documents into two requests of at most 500', async () => {
    const bodies: unknown[] = []
    const { api } = client({
      [BULK]: ({ body }) => {
        bodies.push(body)
        const sent = body as { documents?: { key: string }[] }
        return [
          200,
          {
            results: (sent.documents ?? []).map((d, i) => ({
              key: d.key,
              locale: 'en-US',
              status: 'created',
              version: i + 1,
            })),
          },
        ]
      },
    })
    const upserts = Array.from({ length: 501 }, (_, i) => ({
      key: `docs/d${i}`,
      locale: 'en-US',
      type: 'json' as const,
      content: { n: i },
      meta: null,
      baseHash: null,
    }))
    const outcome = await push(api, 'acme', 'main', scope, planned({ upserts }), {})
    expect(bodies).toHaveLength(2)
    expect((bodies[0] as { documents: unknown[] }).documents).toHaveLength(500)
    expect((bodies[1] as { documents: unknown[] }).documents).toHaveLength(1)
    expect(Object.keys(outcome.lock)).toHaveLength(501)
  })

  it('sends _schemas documents in their own first batch, before the bodies bound to them', async () => {
    const bodies: { documents?: { key: string }[]; deletions?: { key: string }[] }[] = []
    const { api } = client({
      [BULK]: ({ body }) => {
        const sent = body as { documents?: { key: string }[]; deletions?: { key: string }[] }
        bodies.push(sent)
        return [
          200,
          {
            results: [
              ...(sent.documents ?? []).map((d) => ({
                key: d.key,
                locale: 'en-US',
                status: 'created',
                version: 1,
              })),
              ...(sent.deletions ?? []).map((d) => ({
                key: d.key,
                locale: 'en-US',
                status: 'deleted',
                version: null,
              })),
            ],
          },
        ]
      },
    })
    const upsert = (key: string) => ({
      key,
      locale: 'en-US',
      type: 'json' as const,
      content: { k: key },
      meta: null,
      baseHash: null,
    })
    await push(
      api,
      'acme',
      'main',
      scope,
      planned({
        upserts: [upsert('docs/intro'), upsert('_schemas/hero'), upsert('_singletons/settings')],
        deletions: [{ key: 'docs/gone', locale: 'en-US', baseHash: null }],
      }),
      {},
    )
    expect(bodies).toHaveLength(2)
    expect(bodies[0].documents?.map((d) => d.key)).toEqual(['_schemas/hero'])
    expect(bodies[0].deletions ?? []).toEqual([])
    expect(bodies[1].documents?.map((d) => d.key)).toEqual(['docs/intro', '_singletons/settings'])
    expect(bodies[1].deletions?.map((d) => d.key)).toEqual(['docs/gone'])
  })

  it('keeps the batches that committed when a later one is refused', async () => {
    const seen: Lock[] = []
    let call = 0
    const { api } = client({
      [BULK]: ({ body }): Answer => {
        call += 1
        const sent = body as { documents: { key: string }[] }
        if (call === 2) {
          return [
            409,
            {
              error: 'base_mismatch',
              message: 'Moved on.',
              conflicts: [
                { key: sent.documents[0].key, locale: 'en-US', remoteVersion: 9, remoteHash: null },
              ],
            },
          ]
        }
        return [
          200,
          {
            results: sent.documents.map((d, i) => ({
              key: d.key,
              locale: 'en-US',
              status: 'created',
              version: i + 1,
            })),
          },
        ]
      },
    })
    const upserts = Array.from({ length: 501 }, (_, i) => ({
      key: `docs/d${String(i).padStart(3, '0')}`,
      locale: 'en-US',
      type: 'json' as const,
      content: { n: i },
      meta: null,
      baseHash: null,
    }))
    const failed = push(api, 'acme', 'main', scope, planned({ upserts }), {}, (lock) => {
      seen.push(lock)
    })
    const error = await failed.catch((e: unknown) => e as DecisionError & { partialLock?: Lock })
    expect(error).toBeInstanceOf(DecisionError)
    expect((error as DecisionError).exitCode).toBe(3)
    // Each sync/bulk call is its own transaction: batch one really happened.
    expect(seen).toHaveLength(1)
    expect(Object.keys(seen[0])).toHaveLength(500)
    expect(Object.keys((error as { partialLock?: Lock }).partialLock ?? {})).toHaveLength(500)
    expect((error as DecisionError).message).toContain('Batch 2 of 2 was refused')
    expect((error as DecisionError).message).toContain('before it went through')
  })

  it('turns a 409 base_mismatch into a decision and leaves the lock untouched', async () => {
    const { api } = client({
      [BULK]: () => [
        409,
        {
          error: 'base_mismatch',
          message: 'The server has moved past the base you named.',
          conflicts: [
            { key: 'docs/intro', locale: 'en-US', remoteVersion: 9, remoteHash: hash('f') },
            { key: 'docs/hero', locale: 'de-DE', remoteVersion: null, remoteHash: null },
          ],
        },
      ],
    })
    const before: Lock = { [lockKey('docs/intro', 'en-US')]: { version: 3, hash: hash('a') } }
    const failed = push(
      api,
      'acme',
      'main',
      scope,
      planned({
        upserts: [
          {
            key: 'docs/intro',
            locale: 'en-US',
            type: 'md',
            content: '# Hi',
            meta: null,
            baseHash: hash('a'),
          },
        ],
      }),
      before,
    )
    const error = await failed.catch((e: unknown) => e as DecisionError)
    expect(error).toBeInstanceOf(DecisionError)
    expect((error as DecisionError).exitCode).toBe(3)
    expect((error as DecisionError).message).toContain('docs/intro (en-US): server is at v9')
    expect((error as DecisionError).message).toContain('docs/hero (de-DE): server is at no version')
    expect(before).toEqual({ [lockKey('docs/intro', 'en-US')]: { version: 3, hash: hash('a') } })
  })
})

describe('a data lake', () => {
  it('plans a lake from its file and sends it back unchanged, in the ordinary batch', async () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'quillet-push-')), 'content')
    mkdirSync(join(dir, '_lakes'), { recursive: true })
    writeFileSync(
      join(dir, '_lakes', 'checkout-errors.en-US.json'),
      '{\n  "done": { "$ref": "common/done" },\n  "cardDeclined": { "$ref": "errors/card-declined" }\n}\n',
    )
    writeFileSync(
      join(dir, '_lakes', 'checkout-errors.en-US.meta.json'),
      '{"title":"Checkout errors"}',
    )
    const p = plan(report([entry('_lakes/checkout-errors', 'new-local')]), dir, {
      allowDelete: false,
      force: false,
    })
    expect(p.upserts).toEqual([
      {
        key: '_lakes/checkout-errors',
        locale: 'en-US',
        type: 'json',
        content: { done: { $ref: 'common/done' }, cardDeclined: { $ref: 'errors/card-declined' } },
        meta: { title: 'Checkout errors' },
        baseHash: null,
      },
    ])

    const bodies: { documents?: { key: string; content: unknown; title?: unknown }[] }[] = []
    const { api } = client({
      [BULK]: ({ body }) => {
        const sent = body as (typeof bodies)[number]
        bodies.push(sent)
        return [
          200,
          {
            results: (sent.documents ?? []).map((d) => ({
              key: d.key,
              locale: 'en-US',
              status: 'created',
              version: 1,
            })),
          },
        ]
      },
    })
    await push(api, 'acme', 'main', [{ prefix: '_lakes/' }], p, {})
    // One batch: a lake is not a component, so nothing has to land before it.
    expect(bodies).toHaveLength(1)
    expect(bodies[0].documents?.map((d) => d.key)).toEqual(['_lakes/checkout-errors'])
    // The `{ "$ref" }`s and the title reach the server as the files hold them, the
    // fields in their file order, since a lake delivers its fields in stored order.
    const sent = bodies[0].documents![0]
    expect(sent.content).toEqual({
      done: { $ref: 'common/done' },
      cardDeclined: { $ref: 'errors/card-declined' },
    })
    expect(Object.keys(sent.content as object)).toEqual(['done', 'cardDeclined'])
    expect(sent.title).toBe('Checkout errors')
  })

  // A lake's property names are dotted paths; the CLI sends them as the file holds
  // them and leaves checking and expanding them to the API.
  const lakeWith = (text: string) => {
    const dir = join(mkdtempSync(join(tmpdir(), 'quillet-push-')), 'content')
    mkdirSync(join(dir, '_lakes'), { recursive: true })
    writeFileSync(join(dir, '_lakes', 'site.en-US.json'), text)
    return dir
  }

  const recordingBulk = (
    bodies: { documents?: { key: string; content: unknown }[] }[],
  ): Record<string, Route> => ({
    [BULK]: ({ body }) => {
      const sent = body as (typeof bodies)[number]
      bodies.push(sent)
      return [
        200,
        {
          results: (sent.documents ?? []).map((d) => ({
            key: d.key,
            locale: 'en-US',
            status: 'created',
            version: 1,
          })),
        },
      ]
    },
  })

  it('sends a lake whose property names are dotted paths exactly as the file holds them', async () => {
    const content = {
      'errors.card-declined': { $ref: 'errors/card-declined' },
      'general.buttons.add': { $ref: 'general/buttons/add' },
      done: { $ref: 'common/done' },
    }
    const dir = lakeWith(JSON.stringify(content, null, 2) + '\n')
    const p = plan(report([entry('_lakes/site', 'new-local')]), dir, {
      allowDelete: false,
      force: false,
    })

    const bodies: { documents?: { key: string; content: unknown }[] }[] = []
    const { api } = client(recordingBulk(bodies))
    await push(api, 'acme', 'main', [{ prefix: '_lakes/' }], p, {})
    expect(bodies).toHaveLength(1)
    const sent = bodies[0].documents![0]
    expect(sent.key).toBe('_lakes/site')
    expect(sent.content).toEqual(content)
    expect(Object.keys(sent.content as object)).toEqual([
      'errors.card-declined',
      'general.buttons.add',
      'done',
    ])
    expect(sent.content).toHaveProperty(['errors.card-declined'], { $ref: 'errors/card-declined' })
    expect(sent.content).not.toHaveProperty(['errors'])
  })

  it('pushes nothing for a lake of dotted paths left as it was pulled, or only reordered', async () => {
    const content = {
      'errors.card-declined': { $ref: 'errors/card-declined' },
      'general.buttons.add': { $ref: 'general/buttons/add' },
      done: { $ref: 'common/done' },
    }
    const dir = lakeWith(JSON.stringify(content, null, 2) + '\n')
    const lock: Lock = {
      [lockKey('_lakes/site', 'en-US')]: { version: 4, hash: contentHash(content) },
    }
    const remote = [{ key: '_lakes/site', locale: 'en-US', version: 4, hash: contentHash(content) }]
    const DIFF = 'POST /api/v1/projects/acme/envs/main/sync/diff'
    const bodies: { documents?: { key: string; content: unknown }[] }[] = []
    const { api, calls } = client({
      [DIFF]: ({ body }): Answer => [200, answerDiff(body, remote)],
      ...recordingBulk(bodies),
    })
    const lakes = [{ prefix: '_lakes/' }]

    const first = await diff(api, 'acme', 'main', dir, lakes, lock)
    expect(first.entries.map((e) => [e.key, e.status])).toEqual([['_lakes/site', 'unchanged']])
    const p = plan(first, dir, { allowDelete: false, force: false })
    expect(p.upserts).toEqual([])
    await push(api, 'acme', 'main', lakes, p, lock)

    // The same paths and references, reordered and on one line.
    writeFileSync(
      join(dir, '_lakes', 'site.en-US.json'),
      JSON.stringify({
        done: content.done,
        'general.buttons.add': content['general.buttons.add'],
        'errors.card-declined': content['errors.card-declined'],
      }),
    )
    const second = await diff(api, 'acme', 'main', dir, lakes, lock)
    expect(second.entries.map((e) => [e.key, e.status])).toEqual([['_lakes/site', 'unchanged']])

    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([DIFF, DIFF])
    expect(bodies).toHaveLength(0)
  })
})
