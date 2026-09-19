# CLI review follow-up Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let `quillet publish` send a batch the CMS would accept when the per-key preflight cannot see what the batch supplies: a schema published alongside its documents, or a changed schema alongside documents valid under it.

**Architecture:** One change in `src/commands/publish.ts`. A blocker whose `target` is in the batch is waived, as today. A blocker with no target is about the document's own body or schema; when the batch holds more than one document it becomes a warning and the POST decides, because the CMS validates the real batch against the schemas in it. A single-document batch still refuses, since nothing in it could satisfy the blocker.

**Tech Stack:** TypeScript (ESM, Node 22), vitest.

**Spec:** `/Users/iegorkozakov/orca/workspaces/quillet-cms/review-fixes/docs/reviews/2026-09-19-cms-sdk-cli-follow-up.md` — the P2 CLI item. The CMS is separately gaining a `target` on schema blockers (CMS branch `feat/review-follow-up`), which the existing waiver then covers; this change covers the changed-schema case that no target can express.

## Global Constraints

- Work in `/Users/iegorkozakov/projects/Quillet/quillet-cli-review-fixes` on branch `feat/review-follow-up` (branched from the merged `main`, dependencies installed). Never `cd` elsewhere.
- Iterate with `npx vitest run test/commands/publish.test.ts`; before the final commit run `npm test`, `npm run typecheck`, `npm run lint` (`npm run format` if prettier complains).
- One commit per task, repo style, ending with `Co-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>`. Never `git stash`. Never touch `main`.
- Do not touch `openapi.json` or `src/api/schema.ts`.

---

### Task 1: A blocker with no target is a warning in a batch

**Files:**
- Modify: `src/commands/publish.ts` (the block from `const batch = new Set(keys)` to `if (blocked.length) throw new CliError(…)`)
- Test: `test/commands/publish.test.ts`
- Modify: `README.md` only if it describes the preflight refusing (search for "blocker" and "publish"); otherwise leave it.

**Interfaces:** none new. `ctx.out.warn(line)` already exists and writes to stderr.

- [ ] **Step 1: Write the failing tests**

After `'lets a page and the component it inlines go in one batch'`:

```ts
  it('lets a schema and the documents bound to it go in one batch, and lets the publish decide', async () => {
    const schemaFirst = {
      problems: { schema: 'Publish the schema "page" first.' },
      blockers: [{ path: 'schema', message: 'Publish the schema "page" first.', target: null }],
    }
    const { fetch, calls } = fakeApi({
      'GET /api/v1/projects/acme/envs/main/publish-impact/*': ({ path }) => {
        const key = path.split('/publish-impact/')[1]
        return [200, key === 'pages/home' ? impact(key, schemaFirst) : impact(key)]
      },
      'POST /api/v1/projects/acme/envs/main/publish': () => [
        200,
        { results: [result('_schemas/page'), result('pages/home')] },
      ],
    })
    const io = fakeIo({ env, fetch })
    // The preflight cannot see the schema in this batch, and a changed schema
    // could never be named by a target at all: the publish itself is the authority.
    expect(await run(['publish', '_schemas/page', 'pages/home'], io, [publish])).toBe(0)
    expect(calls.at(-1)?.path).toBe('/api/v1/projects/acme/envs/main/publish')
    expect(calls.at(-1)?.body).toEqual({
      documents: [{ key: '_schemas/page' }, { key: 'pages/home' }],
    })
    expect(stderrOf(io)).toContain('Publish the schema "page" first.')

    // Alone, nothing in the batch can satisfy it: refused before the POST as before.
    const alone = fakeIo({ env, fetch })
    const before = calls.length
    expect(await run(['publish', 'pages/home'], alone, [publish])).toBe(1)
    expect(stderrOf(alone)).toContain('Publish the schema "page" first.')
    expect(calls.slice(before).map((c) => c.path)).toEqual([
      '/api/v1/projects/acme/envs/main/publish-impact/pages/home',
    ])
  })
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npx vitest run test/commands/publish.test.ts`
Expected: the new test FAILS — exit 1 on the first `run`.

- [ ] **Step 3: Split blockers into refusals and warnings**

Replace the block from `const batch = new Set(keys)` through `if (blocked.length) throw new CliError(blocked.join('\n'))` with:

```ts
        // A blocker names a document the publish would refuse — unless it is in this
        // very batch. The CMS publishes a batch as one release, so a page and the
        // component it inlines go live together; the per-key preflight cannot know
        // that, and this is where the batch is known.
        //
        // A blocker that names no document is about this one's own body or schema,
        // and a batch of more than one may carry what satisfies it — the schema
        // itself, or a changed schema the body is valid under — which no target
        // could express. The publish is the authority on that; here it is a warning.
        const batch = new Set(keys)
        const refused: string[] = []
        const advisory: string[] = []
        for (const impact of impacts) {
          for (const blocker of impact.blockers) {
            if (blocker.target !== null && batch.has(blocker.target)) continue
            const line = `Cannot publish ${blocker.target ?? impact.key}: ${blocker.message}`
            if (blocker.target === null && keys.length > 1) advisory.push(line)
            else refused.push(line)
          }
        }
        if (refused.length) throw new CliError(refused.join('\n'))
        for (const line of advisory) ctx.out.warn(`${line} — unless this batch supplies it.`)
```

- [ ] **Step 4: Run the file to verify it passes**

Run: `npx vitest run test/commands/publish.test.ts`
Expected: PASS, every test in the file, including `'a blocker refuses the whole run with exit 1 and posts nothing'` (single key, so still refused).

- [ ] **Step 5: README**

Search `README.md` for the publish command's description. If it says the CLI refuses a publish that the preflight blocks, add one sentence: a blocker about a document's own schema is only a warning when the batch holds more than one document, because the publish validates the batch as one release. If nothing describes the preflight, change nothing.

- [ ] **Step 6: Commit**

```bash
git add src/commands/publish.ts test/commands/publish.test.ts README.md
git commit -m "fix(publish): a blocker with no target is a warning inside a batch

The per-key preflight validates against the published schema, so a
schema published with its documents, or a changed schema with bodies
valid under it, was refused before the POST that would have accepted
it. Such a blocker is now a warning when the batch holds more than one
document; the publish decides, as it always did on the server.

Co-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>"
```

---

### Task 2: Whole suite

- [ ] **Step 1: Run everything**

```bash
npm test
npm run typecheck
npm run lint
```

Expected: all pass. Fix any failure in a further commit named for what it fixes.

- [ ] **Step 2: Report**

Write `/private/tmp/claude-501/review-follow-up-cli-report.md` with the commit list (`git log --oneline origin/main..HEAD`), output tails, and every deviation with its reason.
