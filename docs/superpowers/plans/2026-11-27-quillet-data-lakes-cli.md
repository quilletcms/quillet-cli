# Quillet CLI — data lakes key grammar Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `_lakes` becomes the CLI's third reserved root folder, so `_lakes/<name>` is a document key, `_lakes/` a sync scope, and a lake pulls as the plain `json` file it is and pushes back unchanged.

**Architecture:** One entry in `ROOT_FOLDERS` (`src/sync/layout.ts`), which `validKey`, `validPrefix`, `pathFor`, `parsePath` and `scanLocal` all read; the rest is proof and copy. A lake uses the one on-disk layout every document uses, `<contentDir>/_lakes/<name>.<locale>.json` with a `.meta.json` sidecar for its title — the same layout `_schemas/` already uses. No lake-specific command, pull branch or push batch.

**Tech Stack:** TypeScript 6 (ESM), Vitest 5, commander, openapi-fetch, npm 11.

**Spec:** `../quillet-cms/docs/superpowers/specs/2026-11-27-quillet-data-lakes-design.md` — this plan implements §10.1 and the CLI line of §12.

**Decisions this plan takes from the code:**
- **Layout: the ordinary document layout, locale in the file name.** There is only one layout: `pathFor` (`src/sync/layout.ts:80-84`) writes every key, `_schemas/` included, as `<key>.<locale>.<ext>`; components are not laid out differently on disk, they are only *discovered* differently (`src/sync/pull.ts:147-158`, because the document listing does not carry them) and *sent first* (`src/sync/push.ts:263-264`, so bound bodies validate). A lake needs neither: §7 lists lakes through the ordinary document listing with `prefix=_lakes/`, and §5.2 allows a reference to a copy that does not exist yet, so no batch order is needed. The locale stays in the name because the lock, the diff and push identify a document by key *and* locale (`lockKey`), and a locale-less file would need the project's default locale, which the CLI does not know offline. A lake therefore lands at `_lakes/<name>.<default locale>.json`; a file in another locale is sent and refused by the API's rule 3 (422), as a non-default-locale component is today.
- **One segment below `_lakes/` is the API's rule, not the CLI's.** `validKey` admits `_singletons/a/b` and `_schemas/a/b` today and leaves the depth rule to the server; `_lakes/` follows suit, validated by the API on push (§10.1).
- **No `openapi.json` refresh.** The CLI calls no lake route, and `openapi.json` only feeds the compile-time types of `openapi-fetch` (`src/api/client.ts`); nothing validates against it at run time. A lake travels through `documents` and `sync/bulk`, whose shapes do not change.

## Global Constraints

- Work on a new local branch `feat/data-lakes` created from `main`. Local commits only: **no push and no pull request** until the whole feature (API, dashboard, SDK, CLI) is finished — a PR triggers the pipeline. No npm publish.
- Commit subjects `feat:` / `test:` / `docs:` / `chore:`; no `Co-Authored-By`, no session link, no AI attribution of any kind.
- Use the Node version the repo pins (check `.nvmrc` / `engines`) and write the PATH line an implementer needs if the default shell Node differs (look under `~/.nvm/versions/node/`).
  - Here: `.nvmrc` is `26`, `engines` `>=22.13`; the default shell Node is v26.8.2, which matches. If `node -v` prints anything but `v26.*`, run `export PATH="$HOME/.nvm/versions/node/v26.8.2/bin:$PATH"` first.
- Scratch files only inside a scratch directory the implementer creates; delete only paths you created; never glob the system temp directory.
- **No version bump by hand**: the `release` workflow sets `package.json`'s version when a release is cut (§10.1 ships as a CLI release alongside the API, `bump=minor`); not part of this plan.
- **Verification:** `npm run lint && npm run typecheck && npm test && npm run build`, all green.

## Review Focus

- A lake's field order is meaningful (§6.2 delivers fields in stored order) and must survive a pull and a push byte for byte — the pull test asserts the exact file text, the push test the exact key order sent.
- A lake file in a non-default locale (`_lakes/checkout-errors.uk-UA.json`) must be scanned as a document, so a push sends it and the API's refusal is seen, rather than being reported as a stray and silently left behind — the scan test asserts it is a document.
- A `_lakes/` scope makes pull ask for `_lakes/_index` in every locale (the folder-settings probe of `src/sync/pull.ts:126-145`); a 404 there must be no problem and write nothing — the pull test asserts `problems` is empty and only the lake is written.
- `quillet init --scope _lakes/` and a `.quilletrc` naming `_lakes/` must be accepted, while `docs/_lakes/` stays refused — the config and `validPrefix` tests.
- A lake's `{ "$ref" }` values and its sidecar title must reach the server exactly as the file holds them, with no rewriting — the push test asserts the sent `content` and `meta`.

---

### Task 1: `_lakes` as the third reserved root folder

**Files:**
- Modify: `src/sync/layout.ts:51-52` (`ROOT_FOLDERS` and its comment), `:153-159` (`validPrefix` comment: "the three reserved root folders")
- Modify: `src/commands/content.ts:24-30` (`requireKey` comment and its message's examples)
- Modify: `src/config.ts:124-125` (comment)
- Modify: `README.md:74-78`, `:105-108`, `:137-141`
- Test: `test/sync/layout.test.ts`, `test/sync/pull.test.ts`, `test/sync/push.test.ts`, `test/commands/content.test.ts`, `test/config.test.ts`

**Interfaces:**
- Produces: `ROOT_FOLDERS = new Set(['_schemas', '_singletons', '_lakes'])`. `validKey`, `validPrefix`, `pathFor`, `parsePath`, `scanLocal` keep their signatures. `requireKey`'s message becomes `"<key>" is not a document key. A key is lowercase segments joined by / — docs/intro, docs/v1.2/intro, _index, docs/_index, _schemas/hero, _singletons/settings or _lakes/checkout-errors.`

- [ ] **Step 1: Branch**

```bash
cd /Users/iegorkozakov/projects/Quillet/quillet-cli
git switch main && git switch -c feat/data-lakes
```

- [ ] **Step 2: Write the failing tests**

`test/sync/layout.test.ts`, in `describe('the reserved shapes and dotted keys')`:
```ts
it('carries a data lake both ways, and refuses the folder alone', () => {
  expect(pathFor('content', '_lakes/checkout-errors', 'en-US', 'json')).toBe(
    join('content', '_lakes', 'checkout-errors.en-US.json'),
  )
  expect(parsePath('content', join('content', '_lakes', 'checkout-errors.en-US.json'))).toEqual({
    key: '_lakes/checkout-errors', locale: 'en-US', type: 'json',
  })
  expect(validKey(['_lakes', 'checkout-errors'])).toBe(true)
  expect(validKey(['_lakes'])).toBe(false)
  expect(validKey(['docs', '_lakes', 'x'])).toBe(false)
  expect(parsePath('content', join('content', '_lakes.en-US.json'))).toBeNull()
})
it('scans a lake into a document in any locale, and leaves the locale rule to the API', () => {
  // content/_lakes/checkout-errors.en-US.json '{"done":{"$ref":"common/done"}}'
  // content/_lakes/checkout-errors.uk-UA.json '{}'
  const scan = scanLocal(dir, [{ prefix: '_lakes/' }])
  expect(scan.docs.map((d) => `${d.key} ${d.locale}`)).toEqual([
    '_lakes/checkout-errors en-US', '_lakes/checkout-errors uk-UA',
  ])
  expect(scan.ignored).toEqual([])
})
```
(add `validKey` to the file's import from `../../src/sync/layout.js`). In `describe('validPrefix')`, extend the existing test or add:
```ts
it('accepts _lakes/ at the root only', () => {
  expect(validPrefix('_lakes/')).toBe(true)
  expect(validPrefix('docs/_lakes/')).toBe(false)
  expect(validPrefix('_lakes')).toBe(false)
})
```

`test/config.test.ts`, in `it('takes every prefix the CMS grammar allows, and refuses the rest')`: add `{ "prefix": "_lakes/" }` to the scope read back (expect `'_lakes/'` in the answered list, after `'_singletons/'`) and `'docs/_lakes/'` to the refused list.

`test/commands/content.test.ts`: in `it('accepts _index, _schemas, _singletons and a dotted segment')` add a `content get _lakes/checkout-errors` run, expected `0`, and its path `/api/v1/projects/acme/envs/main/documents/_lakes/checkout-errors` in the asserted call list (rename the test `'accepts _index, _schemas, _singletons, _lakes and a dotted segment'`); in `it('refuses a bare reserved word and a shouted segment, without a request')` add `'_lakes'` to the keys.

`test/sync/pull.test.ts`, in `describe('pull')`, using the file's `server()` and `workingCopy()`:
```ts
it('writes a data lake as the json file it is, its title in the sidecar', async () => {
  const content = { done: { $ref: 'common/done' }, cardDeclined: { $ref: 'errors/card-declined' } }
  const dir = workingCopy({})
  const { api } = server([
    { key: '_lakes/checkout-errors', locale: 'en-US', type: 'json', content, version: 3, title: 'Checkout errors' },
  ])
  const out = await pull(api, 'acme', 'main', dir, [{ prefix: '_lakes/' }], ['en-US', 'uk-UA'], {}, { force: false })
  expect(out.problems).toEqual([])
  expect(out.written.map((path) => path.replace(dir + '/', ''))).toEqual(['_lakes/checkout-errors.en-US.json'])
  expect(read(dir, '_lakes/checkout-errors.en-US.json')).toBe(JSON.stringify(content, null, 2) + '\n')
  expect(JSON.parse(read(dir, '_lakes/checkout-errors.en-US.meta.json'))).toEqual({ title: 'Checkout errors' })
  expect(out.lock[lockKey('_lakes/checkout-errors', 'en-US')]).toEqual({
    version: 3, hash: contentHash(content), meta: { title: 'Checkout errors' },
  })
})
```
(If the lock entry the existing sidecar test records has another shape, match that test's: `it('records the sidecar it wrote in the lock, so a later edit of it is visible')`.)

`test/sync/push.test.ts`, in `describe('plan')` — or a new `describe('a data lake')` using the file's `client`, `report`, `entry` and `BULK`:
```ts
it('plans a lake from its file and sends it back unchanged, in the ordinary batch', async () => {
  // a fresh content dir: _lakes/checkout-errors.en-US.json =
  //   '{\n  "done": { "$ref": "common/done" },\n  "cardDeclined": { "$ref": "errors/card-declined" }\n}\n'
  // and _lakes/checkout-errors.en-US.meta.json = '{"title":"Checkout errors"}'
  const p = plan(report([entry('_lakes/checkout-errors', 'new-local')]), dir, { allowDelete: false, force: false })
  expect(p.upserts).toEqual([{
    key: '_lakes/checkout-errors', locale: 'en-US', type: 'json',
    content: { done: { $ref: 'common/done' }, cardDeclined: { $ref: 'errors/card-declined' } },
    meta: { title: 'Checkout errors' }, baseHash: null,
  }])
  // push(api, 'acme', 'main', [{ prefix: '_lakes/' }], p, {}) against a BULK route that records bodies
  expect(bodies).toHaveLength(1)
  expect(bodies[0].documents?.map((d) => d.key)).toEqual(['_lakes/checkout-errors'])
  expect(Object.keys(bodies[0].documents![0].content as object)).toEqual(['done', 'cardDeclined'])
})
```

- [ ] **Step 3: Run them to verify they fail**

Run: `npx vitest run test/sync/layout.test.ts test/sync/pull.test.ts test/sync/push.test.ts test/commands/content.test.ts test/config.test.ts`
Expected: FAIL — `pathFor` throws `"_lakes/checkout-errors" ("en-US") is not a document key and locale the CMS can hold`, pull reports that sentence as a problem and writes nothing, `content get _lakes/checkout-errors` exits 2, `_lakes/` is refused as a scope.

- [ ] **Step 4: Add `'_lakes'` to `ROOT_FOLDERS`** in `src/sync/layout.ts`, and bring the comments at `layout.ts:51`, `layout.ts:153-159`, `content.ts:24` and `config.ts:124-125` and `requireKey`'s message (Interfaces block) up to three reserved folders.

- [ ] **Step 5: Run the tests to verify they pass**

Run: `npx vitest run test/sync/layout.test.ts test/sync/pull.test.ts test/sync/push.test.ts test/commands/content.test.ts test/config.test.ts`
Expected: PASS.

- [ ] **Step 6: README**

- `:74-78`: "…and the reserved `_schemas/`, `_singletons/` and `_lakes/` are prefixes like any other."
- `:105-108`, after the singletons clause: "Data lakes (`_lakes/checkout-errors`) are `json` documents too: a field map of `{ "$ref" }`s in the project's default locale, edited with the same `content` commands; there is no lake command."
- `:137-141`: add "and data lakes at `<contentDir>/_lakes/<name>.<locale>.json` — the default locale only, since a lake has no translations" to the layout sentence.

- [ ] **Step 7: Verify**

Run: `npm run lint && npm run typecheck && npm test && npm run build`
Expected: all green.

- [ ] **Step 8: Commit**

```bash
git add src/sync/layout.ts src/commands/content.ts src/config.ts README.md test/sync/layout.test.ts test/sync/pull.test.ts test/sync/push.test.ts test/commands/content.test.ts test/config.test.ts
git commit -m "feat: _lakes is a reserved root folder, so a data lake syncs as the json file it is"
```
