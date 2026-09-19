# CLI third-review fix Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `quillet publish` treats the per-document preflight as advisory for any batch of more than one document, so a batch the CMS accepts is never refused before the POST.

**Architecture:** One rule change in `src/commands/publish.ts`. Today a blocker is waived when its target is in the batch, advisory when it has no target and the batch has more than one key, and refused otherwise. A named out-of-batch target can also be invalidated by a schema or folder-settings document in the same batch, which the per-key preflight measures against the old published rules; no inference from individual blockers can account for that. So: single-document batch, blockers refuse as before; multi-document batch, every blocker not waived is a warning and the publish decides.

**Tech Stack:** TypeScript (ESM, Node 22), vitest.

**Spec:** `/Users/iegorkozakov/orca/workspaces/quillet-cms/review-third/docs/reviews/2026-09-19-cms-sdk-cli-third-review.md`, the P2 item.

## Global Constraints

- Work in `/Users/iegorkozakov/projects/Quillet/quillet-cli-review-third` on branch `feat/review-third` (from the merged `main`). Never `cd` elsewhere.
- Wait for the dependency install before any npm command: `until grep -q '^cli exit' /tmp/claude-501/cli3-install.log; do sleep 10; done; tail -1 /tmp/claude-501/cli3-install.log` must print `cli exit 0`.
- Iterate with `npx vitest run test/commands/publish.test.ts`; finish with `npm test`, `npm run typecheck`, `npm run lint`.
- One commit per task, repo style, ending with `Co-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>`. Never `git stash`. Never touch `main`. Do not touch `openapi.json` or `src/api/schema.ts`.

---

### Task 1: In a batch, the preflight advises and the publish decides

**Files:**
- Modify: `src/commands/publish.ts` (the block from the comment `// A blocker names a document the publish would refuse` through `for (const line of advisory) ctx.out.warn(line)`)
- Test: `test/commands/publish.test.ts`
- Modify: `README.md` line ~106 (the `publish` bullet)

- [ ] **Step 1: Write the failing test**

After `'lets a schema and the documents bound to it go in one batch, and lets the publish decide'`:

```ts
  it('lets a batch through whose new schema drops a dependency the old one named', async () => {
    // The published `page` schema typed `hero` as a reference to components/hero,
    // which is unpublished; the schema in this batch makes it a plain object. The
    // per-key preflight measures the page against the old schema and names the
    // component, but the CMS validates the batch against the schema in it.
    const oldRule = {
      problems: { 'content.hero': 'Publish "components/hero" first.' },
      blockers: [
        { path: 'content.hero', message: 'Publish "components/hero" first.', target: 'components/hero' },
      ],
    }
    const { fetch, calls } = fakeApi({
      'GET /api/v1/projects/acme/envs/main/publish-impact/*': ({ path }) => {
        const key = path.split('/publish-impact/')[1]
        return [200, key === 'pages/home' ? impact(key, oldRule) : impact(key)]
      },
      'POST /api/v1/projects/acme/envs/main/publish': () => [
        200,
        { results: [result('_schemas/page'), result('pages/home')] },
      ],
    })
    const io = fakeIo({ env, fetch })
    expect(await run(['publish', '_schemas/page', 'pages/home'], io, [publish])).toBe(0)
    expect(calls.at(-1)?.path).toBe('/api/v1/projects/acme/envs/main/publish')
    expect(stderrOf(io)).toContain('Publish "components/hero" first.')

    // Alone, the same blocker still refuses before the POST.
    const alone = fakeIo({ env, fetch })
    const before = calls.length
    expect(await run(['publish', 'pages/home'], alone, [publish])).toBe(1)
    expect(calls.slice(before).some((c) => c.path.endsWith('/publish'))).toBe(false)
  })
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npx vitest run test/commands/publish.test.ts`
Expected: the new test FAILS with exit 1 on the first `run`.

- [ ] **Step 3: One rule for a batch**

Replace the block (both comment paragraphs, the loop, the throw and the warn loop) with:

```ts
        // A blocker names what the publish of this one document would refuse. In a
        // batch that is advice, not a verdict: the CMS publishes a batch as one
        // release, and what one document's preflight refuses another may supply — the
        // component it inlines, the schema it is bound to, or a changed schema or
        // folder setting under which the old refusal no longer applies. The per-key
        // preflight measures against what is published today and cannot see any of
        // that, so for a batch it warns and the publish decides. A document published
        // alone has nothing beside it that could change the answer, so it is refused
        // here, before the POST, as it always was.
        const batch = new Set(keys)
        const advisory = keys.length > 1
        const lines = impacts.flatMap((impact) =>
          impact.blockers
            .filter((blocker) => blocker.target === null || !batch.has(blocker.target))
            .map((blocker) =>
              advisory
                ? `${impact.key}: ${blocker.message} The batch may supply it.`
                : `Cannot publish ${blocker.target ?? impact.key}: ${blocker.message}`,
            ),
        )
        if (lines.length && !advisory) throw new CliError(lines.join('\n'))
        for (const line of lines) ctx.out.warn(line)
```

Note that `const lines = impactLines(impacts)` follows a few lines below; rename this new binding to `warnings` if the two collide, keeping the behaviour.

- [ ] **Step 4: Run the file**

Run: `npx vitest run test/commands/publish.test.ts`
Expected: PASS, every test, including `'a blocker refuses the whole run with exit 1 and posts nothing'` (single key) and the two earlier batch tests.

- [ ] **Step 5: README**

Change the `publish` bullet (~line 106) to:

```markdown
- `publish` shows what else changes before it asks; `--impact` prints that and stops. Publishing one document, what its preflight would refuse is refused before anything is sent; in a batch the preflight warns and the publish decides, since the batch is validated as one release.
```

Wrap to the file's width.

- [ ] **Step 6: Commit**

```bash
git add src/commands/publish.ts test/commands/publish.test.ts README.md
git commit -m "fix(publish): in a batch the preflight warns and the publish decides

A named out-of-batch blocker can be undone by a schema or folder setting
in the same batch, which the per-key preflight measures against the old
published rules; no inference from single-document blockers can see
that. A batch now sends and lets the CMS validate it as one release; a
single document is still refused before the POST.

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

- [ ] **Step 2: Report**

Write `/private/tmp/claude-501/review-third-cli-report.md` with the commit list (`git log --oneline origin/main..HEAD`), output tails, and every deviation with its reason.
