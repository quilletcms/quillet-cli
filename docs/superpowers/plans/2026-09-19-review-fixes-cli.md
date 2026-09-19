# CLI review fixes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close the six CLI defects in the 2026-09-19 review: batch publishing refused by per-document preflight, metadata-only edits lost on pull, pull writing through symlinks, directory backups layering over old ones, directory restores reading through symlinks, and empty-folder `_index` documents missing from backups.

**Architecture:** Every fix is local to one module with one test file beside it. `src/commands/publish.ts` filters blockers against the batch; `src/sync/pull.ts` compares sidecars the way `diff.ts` already does; `src/sync/layout.ts` refuses to write through links; `src/backup/archive.ts` builds a directory backup beside its target and swaps it in, and resolves every read to a real path inside the archive; `src/backup/export.ts` asks the CMS listing to include `_index` rows (a CMS change on the same date adds that flag).

**Tech Stack:** TypeScript (ESM, Node 22), vitest, openapi-fetch with types generated from `openapi.json` by `npm run api:types`.

**Spec:** `/Users/iegorkozakov/orca/workspaces/quillet-cms/review-fixes/docs/reviews/2026-09-19-cms-sdk-cli-review.md` — findings 3, 5, 7, 8, 9 and 10.

## Global Constraints

- Work in `/Users/iegorkozakov/projects/Quillet/quillet-cli-review-fixes` on branch `feat/review-fixes`. Never `cd` to the main checkout.
- Run one test file while iterating: `npx vitest run test/<path>.test.ts`. Run `npm test`, `npm run typecheck` and `npm run lint` before the final commit. `npm run format` fixes prettier complaints.
- One commit per task, message in the repo's style (`fix(pull): …`, imperative, lower case after the scope). End every commit message with `Co-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>`.
- Never `git stash`. Never touch `main`.
- Comments explain a decision, not what the code does; match the voice of the surrounding comments.
- Task 6 depends on a file the CMS lane produces. Do it last, and follow its first step exactly.

---

### Task 1: A publish batch is one release (finding 9)

**Files:**
- Modify: `src/commands/publish.ts:57-62`
- Test: `test/commands/publish.test.ts`

**Interfaces:**
- Consumes: `PublishImpactView.blockers[]` items of shape `{ path: string; message: string; target: string | null }` (already in `src/api/schema.ts`).
- Produces: nothing new.

- [ ] **Step 1: Write the failing test**

Add to `test/commands/publish.test.ts`, inside `describe('publish', …)`, after the test named `'a blocker refuses the whole run with exit 1 and posts nothing'`:

```ts
  it('lets a page and the component it inlines go in one batch', async () => {
    const needsHero = {
      problems: { 'content.hero': 'Publish "components/hero-a" first.' },
      blockers: [
        {
          path: 'content.hero',
          message: 'Publish "components/hero-a" first.',
          target: 'components/hero-a',
        },
      ],
    }
    const { fetch, calls } = fakeApi({
      'GET /api/v1/projects/acme/envs/main/publish-impact/*': ({ path }) => {
        const key = path.split('/publish-impact/')[1]
        return [200, key === 'pages/home' ? impact(key, needsHero) : impact(key)]
      },
      'POST /api/v1/projects/acme/envs/main/publish': () => [
        200,
        { results: [result('pages/home'), result('components/hero-a')] },
      ],
    })
    const io = fakeIo({ env, fetch })
    // The CMS publishes a batch as one release, so a blocker naming a key in this
    // same batch is not a blocker.
    expect(await run(['publish', 'pages/home', 'components/hero-a'], io, [publish])).toBe(0)
    expect(calls.at(-1)?.path).toBe('/api/v1/projects/acme/envs/main/publish')
    expect(calls.at(-1)?.body).toEqual({
      documents: [{ key: 'pages/home' }, { key: 'components/hero-a' }],
    })

    // The same blocker with the target left out of the batch still refuses.
    const alone = fakeIo({ env, fetch })
    expect(await run(['publish', 'pages/home'], alone, [publish])).toBe(1)
    expect(stderrOf(alone)).toContain('Publish "components/hero-a" first.')
  })
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npx vitest run test/commands/publish.test.ts`
Expected: the new test FAILS — exit code 1 instead of 0 on the first `run`.

- [ ] **Step 3: Filter blockers against the batch**

In `src/commands/publish.ts`, replace the block that begins `// A blocker is a document the publish would refuse` with:

```ts
        // A blocker names a document the publish would refuse — unless it is in this
        // very batch. The CMS publishes a batch as one release, so a page and the
        // component it inlines go live together; the per-key preflight cannot know
        // that, and this is where the batch is known.
        const batch = new Set(keys)
        const blocked = impacts.flatMap((impact) =>
          impact.blockers
            .filter((blocker) => blocker.target === null || !batch.has(blocker.target))
            .map(
              (blocker) => `Cannot publish ${blocker.target ?? impact.key}: ${blocker.message}`,
            ),
        )
        if (blocked.length) throw new CliError(blocked.join('\n'))
```

- [ ] **Step 4: Run the file to verify it passes**

Run: `npx vitest run test/commands/publish.test.ts`
Expected: PASS, every test in the file. If the existing `'a blocker refuses the whole run…'` test now passes for the wrong reason, check that its blocker's `target` is not one of the keys it publishes; adjust that fixture's `target` to a key outside the batch, never the assertion.

- [ ] **Step 5: Commit**

```bash
git add src/commands/publish.ts test/commands/publish.test.ts
git commit -m "fix(publish): a blocker inside the same batch is not a blocker

The CMS validates a publish against the whole batch, so a page and the
component it inlines may go live together. The CLI asked per key and
refused the pair the server would have accepted.

Co-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>"
```

---

### Task 2: A sidecar edited locally is local work (finding 3)

**Files:**
- Modify: `src/sync/pull.ts:170-206` (the loop over `ordered`), plus its imports
- Test: `test/sync/pull.test.ts`

**Interfaces:**
- Consumes: `sameMeta(a: Meta | null, b: Meta | null): boolean` exported from `src/sync/diff.ts`; `readMeta(contentDir, key, locale): Meta | null` and `normaliseMeta(meta: Meta | null): Meta | null` from `src/sync/layout.ts`.
- Produces: `DiffEntry.metaChanged` is now `true` when the sidecar is what changed; `pull` keeps that document.

- [ ] **Step 1: Write the failing test**

Add to `test/sync/pull.test.ts` after the test named `'records the sidecar it wrote in the lock, so a later edit of it is visible'`:

```ts
  it('keeps a sidecar edited locally when the body has not changed, and reports it', async () => {
    const dir = workingCopy({
      'docs/fresh.en-US.json': '{\n  "a": 1\n}\n',
      'docs/fresh.en-US.meta.json': '{\n  "title": "edited locally"\n}\n',
    })
    const id = lockKey('docs/fresh', 'en-US')
    const lock: Lock = {
      [id]: { version: 1, hash: contentHash({ a: 1 }), meta: { title: 'Fresh' } },
    }
    const remote = (version: number, title: string) =>
      server([{ key: 'docs/fresh', locale: 'en-US', type: 'json', content: { a: 1 }, version, title }])

    // The server retitled it too: a conflict, and nothing on disk or in the lock moves.
    const { api: moved } = remote(2, 'remote title')
    const out = await pull(moved, 'acme', 'main', dir, docsScope, ['en-US'], lock, { force: false })
    expect(out.written).toEqual([])
    expect(out.kept.map((e) => [e.key, e.status, e.metaChanged])).toEqual([
      ['docs/fresh', 'conflict', true],
    ])
    expect(JSON.parse(read(dir, 'docs/fresh.en-US.meta.json'))).toEqual({ title: 'edited locally' })
    expect(out.lock[id]).toEqual(lock[id])

    // The server as the lock remembers it: a plain local change, kept all the same.
    const { api: quiet } = remote(1, 'Fresh')
    const again = await pull(quiet, 'acme', 'main', dir, docsScope, ['en-US'], lock, { force: false })
    expect(again.kept.map((e) => [e.status, e.metaChanged])).toEqual([['local-change', true]])
    expect(JSON.parse(read(dir, 'docs/fresh.en-US.meta.json'))).toEqual({ title: 'edited locally' })

    // --force takes the server's sidecar, as it takes the server's body.
    const forced = await pull(moved, 'acme', 'main', dir, docsScope, ['en-US'], lock, { force: true })
    expect(forced.written).toHaveLength(1)
    expect(JSON.parse(read(dir, 'docs/fresh.en-US.meta.json'))).toEqual({ title: 'remote title' })
    expect(forced.lock[id]).toEqual({
      version: 2,
      hash: contentHash({ a: 1 }),
      meta: { title: 'remote title' },
    })
  })
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npx vitest run test/sync/pull.test.ts`
Expected: FAIL — `out.written` has one path and `out.kept` is empty.

- [ ] **Step 3: Compare the sidecar as the body is compared**

In `src/sync/pull.ts`:

Add `readMeta` to the import list from `./layout.js`, and change the `DiffEntry` import line to also bring the value:

```ts
import { sameMeta, type DiffEntry } from './diff.js'
```

Then in the loop over `ordered`, replace from `const found = byIdentity.get(id) ?? null` through the `continue` of the `if (localChanged && !options.force)` block, and the `const fields = normaliseMeta(metaOf(view))` line after it, with:

```ts
    const found = byIdentity.get(id) ?? null
    const localHash = found ? contentHash(readBody(found)) : null
    const localMeta = found ? readMeta(contentDir, found.key, found.locale) : null
    const fields = normaliseMeta(metaOf(view))
    const localChanged =
      localHash !== null && (entry ? localHash !== entry.hash : localHash !== remoteHash)
    // The sidecar is local work as much as the body is: a title edited while the body
    // stayed put must not be replaced by the server's. Measured against the lock, as
    // the body is, or against the server when the lock has nothing to measure by.
    const metaChanged = found !== null && !sameMeta(localMeta, entry ? (entry.meta ?? null) : fields)
    if ((localChanged || metaChanged) && !options.force) {
      const remoteChanged = entry
        ? remoteHash !== entry.hash || !sameMeta(fields, entry.meta ?? null)
        : true
      kept.push({
        key: view.key,
        locale: view.locale,
        status: remoteChanged ? 'conflict' : 'local-change',
        localHash,
        remoteVersion: view.version,
        remoteHash,
        lock: entry,
        metaChanged,
      })
      continue
    }
```

- [ ] **Step 4: Run the file to verify it passes**

Run: `npx vitest run test/sync/pull.test.ts`
Expected: PASS, every test in the file. The first test (`'writes what the server holds…'`) is the regression guard: documents without sidecars and without `meta` in the lock must still be written.

- [ ] **Step 5: Commit**

```bash
git add src/sync/pull.ts test/sync/pull.test.ts
git commit -m "fix(pull): a sidecar edited locally is kept like an edited body

pull compared body hashes only, so a title, tag or schema changed in the
.meta.json while the body stayed put was replaced by the server's copy
without --force. It is now measured against the lock exactly as the body
is, and reported as a local change or a conflict.

Co-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>"
```

---

### Task 3: Never write through a symbolic link (finding 5)

**Files:**
- Modify: `src/sync/layout.ts` (`writeDoc`, plus a new exported `assertNoLink`)
- Test: `test/sync/layout.test.ts`, `test/sync/pull.test.ts`

**Interfaces:**
- Produces: `assertNoLink(contentDir: string, path: string): void` — throws `CliError` when any component of `path` below `contentDir` is a symbolic link.

- [ ] **Step 1: Write the failing layout test**

In `test/sync/layout.test.ts`, add `symlinkSync` to the `node:fs` import and `CliError` to the `../../src/api/errors.js` import. Add inside the `describe` that holds `'writes json indented, md as-is, and adds or removes the sidecar'`:

```ts
  it('refuses to write through a symbolic link, whether the file or a folder is one', () => {
    const outside = mkdtempSync(join(tmpdir(), 'quillet-outside-'))
    const canary = join(outside, 'canary.md')
    writeFileSync(canary, 'ORIGINAL')
    const dir = mkdtempSync(join(tmpdir(), 'quillet-layout-'))
    mkdirSync(join(dir, 'docs'))
    // A checked-out link where a document would go: the scan does not list it, so a
    // pull sees "no local file" and would write straight through to the target.
    symlinkSync(canary, join(dir, 'docs', 'intro.en-US.md'))
    expect(() => writeDoc(dir, 'docs/intro', 'en-US', 'md', '# Remote', null)).toThrow(CliError)
    expect(readFileSync(canary, 'utf8')).toBe('ORIGINAL')

    // A linked folder is the same hole one level up.
    symlinkSync(outside, join(dir, 'linked'))
    expect(() => writeDoc(dir, 'linked/page', 'en-US', 'md', '# Remote', null)).toThrow(
      /symbolic link/,
    )
    expect(existsSync(join(outside, 'page.en-US.md'))).toBe(false)

    // The sidecar is written through the same check.
    symlinkSync(canary, join(dir, 'docs', 'plain.en-US.meta.json'))
    expect(() => writeDoc(dir, 'docs/plain', 'en-US', 'md', '# Body', { title: 'T' })).toThrow(
      /symbolic link/,
    )
    expect(readFileSync(canary, 'utf8')).toBe('ORIGINAL')
  })
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npx vitest run test/sync/layout.test.ts`
Expected: FAIL — `writeDoc` does not throw, and the canary reads `# Remote`.

- [ ] **Step 3: Add the check and call it from `writeDoc`**

In `src/sync/layout.ts`, add `lstatSync` to the `node:fs` import and `dirname`, `resolve` to the `node:path` import if they are not already there. Add above `writeDoc`:

```ts
/**
 * Refuses a `path` with a symbolic link anywhere between `contentDir` and its leaf.
 *
 * `writeFileSync` follows a link, and the scan does not list one, so a checked-out
 * `intro.en-US.md -> ~/.ssh/config` would look like absent local content that a pull
 * writes — at the other end of the link. `contentDir` itself may be a link: that is
 * the operator's own choice, not the working tree's.
 */
export function assertNoLink(contentDir: string, path: string): void {
  const stop = resolve(contentDir)
  for (let at = resolve(path); at !== stop; at = dirname(at)) {
    if (lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new CliError(`${at} is a symbolic link; Quillet writes only regular files under ${stop}`)
    }
    if (dirname(at) === at) break
  }
}
```

In `writeDoc`, after `const path = pathFor(contentDir, key, locale, type)` and before `mkdirSync`, insert:

```ts
  const metaPath = metaPathFor(contentDir, key, locale)
  assertNoLink(contentDir, path)
  assertNoLink(contentDir, metaPath)
```

and delete the later `const metaPath = metaPathFor(contentDir, key, locale)` line so it is declared once.

- [ ] **Step 4: Run the layout file to verify it passes**

Run: `npx vitest run test/sync/layout.test.ts`
Expected: PASS.

- [ ] **Step 5: Write the pull-level test**

In `test/sync/pull.test.ts`, add `symlinkSync` to the `node:fs` import, and add after the test from Task 2:

```ts
  it('reports a document whose path is a symbolic link, and leaves the link’s target alone', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'quillet-outside-'))
    const canary = join(outside, 'canary.md')
    writeFileSync(canary, 'ORIGINAL')
    const dir = workingCopy({ 'docs/other.en-US.md': '# Other' })
    symlinkSync(canary, join(dir, 'docs', 'intro.en-US.md'))
    const { api } = server([
      { key: 'docs/intro', locale: 'en-US', type: 'md', content: '# Remote', version: 1 },
    ])
    const out = await pull(api, 'acme', 'main', dir, docsScope, ['en-US'], {}, { force: false })
    expect(readFileSync(canary, 'utf8')).toBe('ORIGINAL')
    expect(out.written).toEqual([])
    expect(out.problems).toHaveLength(1)
    expect(out.problems[0]).toMatch(/symbolic link/)
    expect(out.lock[lockKey('docs/intro', 'en-US')]).toBeUndefined()
  })
```

- [ ] **Step 6: Run the pull file**

Run: `npx vitest run test/sync/pull.test.ts`
Expected: PASS without further code changes — `pull` already catches a `CliError` from `writeDoc` into `problems` and skips the lock.

- [ ] **Step 7: Commit**

```bash
git add src/sync/layout.ts test/sync/layout.test.ts test/sync/pull.test.ts
git commit -m "fix(sync): refuse to write a document or sidecar through a symbolic link

The scan skips links and writeFileSync follows them, so a link planted
in a working tree was invisible local content that a pull overwrote at
the far end. Every component below the content dir is checked first.

Co-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>"
```

---

### Task 4: A directory backup replaces the last one (finding 7)

**Files:**
- Modify: `src/backup/archive.ts` (`scratch`, `openWriter`)
- Test: `test/backup/archive.test.ts`

**Interfaces:**
- Produces: `openWriter(out, 'dir')` builds under `<out>.<8 hex>.partial` beside `out` and moves it into place on `finish`; nothing else observes the staging path.

- [ ] **Step 1: Write the failing test**

In `test/backup/archive.test.ts`, add `readdirSync` to the `node:fs` import and `dirname` to the `node:path` import. Add after `'a directory archive makes no scratch copy and close removes nothing'`:

```ts
  it('replaces an older directory backup rather than layering over it', async () => {
    const out = join(temp(), 'backup')
    await write(out, 'dir')
    // A second, smaller backup to the same place: nothing from the first may survive.
    const writer = openWriter(out, 'dir')
    await writer.file('project.json', '{"slug":"acme"}')
    await writer.finish({ ...manifest, counts: { ...manifest.counts, documents: 0, assets: 0 } })
    const reader = await openReader(out)
    expect(await reader.list('envs/')).toEqual([])
    expect(await reader.list('assets/')).toEqual([])
    expect((await reader.manifest()).counts.documents).toBe(0)
    expect(readdirSync(dirname(out))).toEqual(['backup'])
    expect(scratchDirectories()).toEqual([])
  })
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npx vitest run test/backup/archive.test.ts`
Expected: FAIL — `reader.list('envs/')` still returns the first backup's document.

- [ ] **Step 3: Build beside the target and swap on finish**

In `src/backup/archive.ts`:

Add `randomBytes` from `node:crypto` and `rename` to the `node:fs/promises` import. Split `scratch` so the exit sweep can track any directory:

```ts
/** Remembers `dir` so that a run that never reaches `finish` or `close` still removes it. */
function track(dir: string): string {
  scratchDirs.add(dir)
  if (!sweeping) {
    sweeping = true
    // Synchronous: nothing asynchronous runs on the way out.
    process.on('exit', () => {
      for (const left of scratchDirs) {
        try {
          rmSync(left, { recursive: true, force: true })
        } catch {
          // Best effort: the process is already leaving.
        }
      }
    })
  }
  return dir
}

async function scratch(what: string): Promise<string> {
  return track(await mkdtemp(join(tmpdir(), `quillet-${what}-`)))
}

/**
 * Where a directory backup is built: beside its target, so the finished tree can be
 * renamed into place on the same filesystem, and named so that a stray one is
 * recognisable.
 */
async function partial(target: string): Promise<string> {
  const dir = `${target}.${randomBytes(4).toString('hex')}.partial`
  await mkdir(dir, { recursive: true })
  return track(dir)
}
```

Replace `openWriter` with:

```ts
/**
 * Both kinds are built somewhere else and land on `finish`. A `.tgz` is staged in a
 * temporary directory and packed; a directory is built beside its target and renamed
 * over it, because writing in place over an older backup would keep every file the new
 * one no longer has — a deleted document would come back on restore. The pack lists
 * the files it wrote, sorted, so the tar's entry order is the archive's own and not the
 * filesystem's — two backups of an unchanged project differ only in `createdAt`
 * (spec §8.2).
 */
export function openWriter(out: string, kind: 'dir' | 'tgz'): ArchiveWriter {
  const target = resolve(out)
  const paths: string[] = []
  let staging: Promise<string> | undefined
  const root = () =>
    (staging ??= (async () => {
      await mkdir(dirname(target), { recursive: true })
      return kind === 'dir' ? partial(target) : scratch('backup')
    })())
  const file = async (path: string, content: string | Uint8Array) => {
    paths.push(path)
    await writeInto(await root(), path, content)
  }
  return {
    file,
    finish: async (manifest) => {
      await file(MANIFEST, JSON.stringify(manifest, null, 2) + '\n')
      const built = await root()
      if (kind === 'tgz') {
        try {
          await create({ gzip: true, cwd: built, file: target, portable: true }, [...paths].sort())
        } finally {
          // The archive is the tar; the staged copy goes, packed or not.
          await discard(built)
        }
      } else {
        // The old backup goes only once the new one is complete.
        await rm(target, { recursive: true, force: true })
        await rename(built, target)
        scratchDirs.delete(built)
      }
      return target
    },
  }
}
```

- [ ] **Step 4: Run the file to verify it passes**

Run: `npx vitest run test/backup/archive.test.ts`
Expected: PASS. The test `'a directory archive makes no scratch copy and close removes nothing'` must still pass: it asserts on `scratchDirectories()` after `finish`, which is empty again once the partial directory is renamed.

- [ ] **Step 5: Run the backup command tests**

Run: `npx vitest run test/commands/backup.test.ts test/backup/export.test.ts`
Expected: PASS — these write directory archives through `openWriter` and read them back.

- [ ] **Step 6: Commit**

```bash
git add src/backup/archive.ts test/backup/archive.test.ts
git commit -m "fix(backup): a directory backup replaces the old one instead of layering over it

The directory writer wrote files where they landed, so a backup over an
older one kept every file the new one no longer had and a restore could
bring back a deleted document. It is now built beside the target and
renamed into place once complete.

Co-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>"
```

---

### Task 5: A directory restore reads only what is inside the archive (finding 8)

**Files:**
- Modify: `src/backup/archive.ts` (`walk`, `readerOver`)
- Test: `test/backup/archive.test.ts`

**Interfaces:**
- Produces: `ArchiveReader.json`, `.bytes` refuse a path whose real location is outside the archive's real root; `.list` omits symbolic links.

- [ ] **Step 1: Write the failing test**

In `test/backup/archive.test.ts`, add `symlinkSync` to the `node:fs` import. Add after the test from Task 4:

```ts
  it('refuses a directory archive entry that is a link to something outside it', async () => {
    const outside = temp()
    writeFileSync(join(outside, 'secret'), 'LOCAL_SECRET_CANARY')
    const out = join(temp(), 'backup')
    await write(out, 'dir')
    // A valid asset id, pointing at a file on this machine: the lexical check passes,
    // and a restore would read it and upload it to the target CMS.
    const id = 'bcdefghijklmnopqrstuvwxyz2'
    symlinkSync(join(outside, 'secret'), join(out, 'assets', id))
    const reader = await openReader(out)
    await expect(reader.bytes(`assets/${id}`)).rejects.toThrow(/points outside it/)
    await expect(reader.json(`assets/${id}`)).rejects.toThrow(/points outside it/)
    expect(await reader.list('assets/')).toEqual(['assets/a1'])
    // A regular file is still read, through the same resolution.
    expect(await reader.bytes('assets/a1')).toEqual(bytes)
  })
```

- [ ] **Step 2: Run it to verify it fails**

Run: `npx vitest run test/backup/archive.test.ts`
Expected: FAIL — `reader.bytes` resolves with the canary's bytes.

- [ ] **Step 3: Resolve every read to a real path inside the real root**

In `src/backup/archive.ts`, add `realpath` to the `node:fs/promises` import and `sep` to the `node:path` import. In `walk`, replace the two-branch `if` with:

```ts
    if (entry.isDirectory()) found.push(...(await walk(root, path)))
    else if (entry.isFile()) found.push(path)
    // A link is neither: it is not part of the archive, whatever it points at.
```

In `readerOver`, replace the `read` function with:

```ts
  const read = async (path: string) => {
    // Outside the catch: a path that climbs out of the archive is a refusal of its
    // own, not "the archive holds no such file".
    const segments = safePath(path, source)
    const file = join(root, ...segments)
    // The lexical check above, and now the real one: a directory somebody else
    // wrote can hold `assets/<id>` as a link to any file on this machine, and a
    // restore would read it and upload it. Both sides through `realpath`, because
    // the root itself may sit under a link (`/var` on macOS).
    const base = await realpath(root)
    const real = await realpath(file).catch(() => null)
    if (real === null) throw new CliError(`${source} holds no ${path}`)
    if (real !== base && !real.startsWith(base + sep)) {
      throw new CliError(
        `${source} was asked for ${JSON.stringify(path)}, which points outside it`,
      )
    }
    try {
      return await readFile(real)
    } catch {
      throw new CliError(`${source} holds no ${path}`)
    }
  }
```

- [ ] **Step 4: Run the file to verify it passes**

Run: `npx vitest run test/backup/archive.test.ts`
Expected: PASS, including `'refuses a path that climbs out of the archive, through either kind'` (the `/holds no assets\/nothing/` assertion still holds: a missing file fails `realpath` and gets that message).

- [ ] **Step 5: Run the restore tests**

Run: `npx vitest run test/backup/restore.test.ts test/backup/import.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/backup/archive.ts test/backup/archive.test.ts
git commit -m "fix(restore): read a directory archive only through paths that stay inside it

The reader checked paths lexically and then followed links, so an
untrusted backup directory could name assets/<id> as a link to a local
file and have a restore upload it. Every read now resolves both sides
and refuses what lands outside the archive; the listing skips links.

Co-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>"
```

---

### Task 6: A backup archives an empty folder's `_index` (finding 10)

**Files:**
- Modify: `openapi.json`, `src/api/schema.ts` (regenerated), `src/backup/export.ts:150-176`, `README.md` (the sentence about folders that cannot be discovered)
- Test: `test/backup/fixtures.ts`, `test/backup/export.test.ts`

**Interfaces:**
- Consumes: `GET /api/v1/projects/{project}/envs/{env}/documents?includeIndex=true` — a query flag the CMS lane adds on 2026-09-19; when `true` the listing includes folder `_index` rows.
- Produces: nothing new.

- [ ] **Step 1: Bring in the CMS's OpenAPI document**

Run:

```bash
grep -c includeIndex /Users/iegorkozakov/orca/workspaces/quillet-cms/review-fixes/openapi.json
```

Expected: `1` or more. If it prints `0` or the file is missing, the CMS lane has not committed its Task 1 yet: wait, re-running the check every few minutes for up to 40 minutes, before going on. Do not hand-edit `openapi.json` or `src/api/schema.ts`. Once the flag is there:

```bash
npm run api:sync -- /Users/iegorkozakov/orca/workspaces/quillet-cms/review-fixes/openapi.json
git diff --stat
npm run typecheck
```

Expected: `openapi.json` and `src/api/schema.ts` change; typecheck passes.

- [ ] **Step 2: Write the failing test**

In `test/backup/fixtures.ts`, extend `FakeOptions` and `backupFake`:

```ts
export interface FakeOptions {
  /** Answer the asset bytes with something that does not match the archived sha256. */
  corruptAsset?: string
  /** A project that has a root `_index`; without this the fetch by key 404s, as most do. */
  rootIndex?: boolean
  /** A folder holding nothing but its `_index`, which only a listing asked to include them names. */
  emptyFolderIndex?: boolean
}

export const EMPTY_INDEX = 'empty/_index'
```

In `backupFake`, change the `keys` line to:

```ts
  const keys = [
    ...KEYS,
    ...(options.rootIndex ? [ROOT_INDEX] : []),
    ...(options.emptyFolderIndex ? [EMPTY_INDEX] : []),
  ]
```

and the listing branch to:

```ts
      if (kind === 'documents' && key === '') {
        // The listing hides every `_index` unless asked to include them (a backup asks).
        const items = [documentView(LISTED, locale)]
        if (options.emptyFolderIndex && url.searchParams.get('includeIndex') === 'true') {
          items.push(documentView(EMPTY_INDEX, locale))
        }
        return [200, { items, nextCursor: null }]
      }
```

In `test/backup/export.test.ts`, add `EMPTY_INDEX` to the fixtures import and add after `'archives the root `_index`, which no key implies and the listing hides'`:

```ts
  it('archives a folder that holds nothing but its `_index`, which only the listing can name', async () => {
    const { manifest, reader } = await walk(backupFake({ emptyFolderIndex: true }))
    expect(await reader.list('envs/main/documents/empty/')).toEqual([
      documentPath('main', EMPTY_INDEX, 'de-DE'),
      documentPath('main', EMPTY_INDEX, 'en-US'),
    ])
    // 2 environments x 4 keys x 2 locales, 2 versions each.
    expect(manifest.counts).toMatchObject({ documents: 16, versions: 32 })
  })
```

- [ ] **Step 3: Run it to verify it fails**

Run: `npx vitest run test/backup/export.test.ts`
Expected: FAIL — `reader.list('envs/main/documents/empty/')` is empty because the export never sends `includeIndex`.

- [ ] **Step 4: Ask the listing to include folder settings**

In `src/backup/export.ts`, change the listing query to:

```ts
              query: { locale, limit: PAGE, includeIndex: 'true', ...(cursor ? { cursor } : {}) },
```

(`includeIndex` is a string enum in the generated type; if `npm run typecheck` says it wants `true` instead, pass what the type asks for.) Replace the comment above the listing loop, `// The listing, locale by locale, paged. It hides every folder's `_index`.`, with:

```ts
    // The listing, locale by locale, paged — asked to include every folder's `_index`,
    // because a folder holding nothing else has no other path to be found by.
```

And replace the comment `// What the listing does not answer: a folder's `_index`, and every component by name.` with:

```ts
    // What the listing does not answer: every component by name — and, against a CMS
    // older than the `includeIndex` flag, the `_index` of each folder a key implies.
```

Keep the by-key loop as it is: `views.has(...)` skips what the listing already answered.

- [ ] **Step 5: Run the file to verify it passes**

Run: `npx vitest run test/backup/export.test.ts test/backup/restore.test.ts test/commands/backup.test.ts`
Expected: PASS.

- [ ] **Step 6: Correct the README**

In `README.md`, find the sentence near line 164 that says a folder with an `_index` and no document in any locale cannot be discovered through the API and is not archived. Replace it with:

```markdown
A folder that holds nothing but its `_index` is archived too: the backup asks the listing to include folder settings, which the dashboard's own listing hides.
```

- [ ] **Step 7: Commit**

```bash
git add openapi.json src/api/schema.ts src/backup/export.ts test/backup/fixtures.ts test/backup/export.test.ts README.md
git commit -m "fix(backup): archive a folder that holds only its _index

The listing hides folder settings and the backup inferred folders from
the keys it saw, so a folder with an _index and no other document was
silently left out. The listing is now asked to include them; the by-key
fallback stays for a CMS without the flag.

Co-Authored-By: Claude Fable 5.1 <noreply@anthropic.com>"
```

---

### Task 7: Whole suite, typecheck, lint

- [ ] **Step 1: Run everything**

```bash
npm test
npm run typecheck
npm run lint
```

Expected: all pass. `npm run format` then re-run lint if prettier complains. If anything fails, fix it in the task it belongs to and amend nothing — make a further commit named for what it fixes.

- [ ] **Step 2: Write the report**

Write `/private/tmp/claude-501/review-fixes-cli-report.md` with: the commit list (`git log --oneline main..HEAD`), the test/typecheck/lint output tails, and anything you deviated from in this plan and why.
