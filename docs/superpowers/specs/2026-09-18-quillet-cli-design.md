# Quillet — `@quillet/cli`, the command line

Status: designed 2026-09-18. Builds on the CMS design (`quillet-cms/docs/superpowers/specs/2026-09-09-quillet-cms-design.md`, §5.1 management API and §7 CLI, whose sync scope, on-disk layout and three-way diff are taken here unchanged) and on the SDK design (`quillet-js/docs/superpowers/specs/2026-09-18-quillet-js-sdk-design.md`, §3 configuration, which this shares). Two CMS follow-ups this design depends on for parts of its surface are named in §10 and designed separately.

## 1. What this is

Everything a person or a CI job does to a Quillet project from a terminal: sign in, manage content, publish, manage files and folders, generate types, keep a folder of content in sync with a repository, and take and restore backups. It talks only to the management API (`/api/v1`) with a `cli` key, or a personal token once the CMS has them (§10.1).

### 1.1 Relationship to the SDK

None at the package level. The SDK is a site runtime over the delivery API; the CLI is a developer tool over the management API. They share a config file (§3), a credential variable name (§4), the practice of generating wire types from the CMS's `openapi.json`, and the shape of their errors — and nothing else. The CLI copies the few small helpers it needs rather than depending on `@quillet/sdk`, so the two evolve on their own clocks. If a command ever needs to read published content the way a site does, that command imports the SDK, and only that command.

### 1.2 Scope

In: `login`/`logout`/`whoami`; seeing and choosing projects and environments (creating environments included, since a restore or a pipeline needs a target); content read, write, delete, history and restore; publish and unpublish with impact; components (`_schemas/`), singletons and folder settings; translations, review and the work queue; type generation; assets and media folders; the sync workflow (`init`, `pull`, `push`, `diff`, `status`); `backup` and `restore`. `--json` on every command.

Out, by decision: the CLI operates the data of an existing project and does not administer projects or people — no project creation, no members, no API-key management; those stay on the dashboard. Backups export neither keys nor members.

Out, and why: full-fidelity restore (needs a CMS import route, §10.2); environment promotion (`quillet promote`, deferred by the promotion design until its routes ship); a browser login flow (§4 explains); interactive editors; anything that talks to Mongo or a bucket directly — this tool holds an API credential and nothing else.

### 1.3 Runtimes

Node 22.12 or later (the config loader relies on `require()` of ES modules, as the SDK's does), developed and tested on 26. macOS, Linux and Windows; paths and the credentials file are handled with `node:path` and `node:os`, never string concatenation.

## 2. Package shape

`@quillet/cli` on npm, published from the `quillet-cli` repository, ESM only, built by `tsc`, bin `quillet`. Dependencies, pinned at design time: `commander` 15 (the command tree and help), `openapi-fetch` 0.17 (a typed client over the generated paths), `tar` 7 (archives), `@inquirer/prompts` 8 (the login prompt and confirmations), `picocolors` 1 (colour that respects `NO_COLOR` and non-TTY). Dev: `openapi-typescript` 7, TypeScript 6, Vitest, ESLint and Prettier with the CMS's rules.

```
src/
  main.ts            run(argv, io): builds the commander program, parses, returns the exit code
  cli.ts             #!/usr/bin/env node — calls run(process.argv.slice(2), realIo)
  io.ts              Io: stdout, stderr, stdin, isTTY, env, cwd, home, fetch, now
  api/schema.ts      generated from openapi.json (committed)
  api/client.ts      createApi(config, credential, fetch): openapi-fetch client + retry + errors
  api/errors.ts      CliError tree, envelope mapping, redaction
  config.ts          .quilletrc + env + flags → Config (apiUrl, project, env, sync)
  credentials.ts     ~/.quillet/credentials read/write, QUILLET_MANAGEMENT_KEY
  output.ts          tables, key/value blocks, --json, colour
  commands/<group>.ts  one file per group in §6, each exporting register(program, ctx)
  sync/layout.ts     key+locale ↔ file path, extensions by type
  sync/lock.ts       quillet.lock read/write
  sync/diff.ts       local scan + sync/diff call → verdicts
  sync/push.ts       plan → sync/bulk batches with baseHash
  sync/pull.ts       remote → files + lock
  backup/export.ts   the walk that writes an archive
  backup/archive.ts  the format (§8.1): write/read a directory or .tgz
  backup/restore.ts  the lossy restore (§8.3)
```

`run(argv, io)` is the only entry the tests need: every command test drives the real parser with a fake API, fake stdio and a temporary home. `io.fetch` is injectable, so nothing in the test suite touches the network.

## 3. Configuration

The same file the SDK reads, with the same rules (SDK design §3): `.quilletrc` (JSON), `.quilletrc.json`, or `quillet.config.{js,mjs,ts}` found by walking up from the working directory, or the file `QUILLET_CONFIG` names; `${VAR}` resolved from the environment, with `QUILLET_MANAGEMENT_KEY`, `QUILLET_KEY_ID` and `QUILLET_KEY_SECRET` refused as sources; unknown keys refused; `project` and `env` validated as slugs.

The CLI reads `apiUrl`, `project`, `env` and `locale` and adds one section of its own:

```json
{
  "apiUrl": "https://cms.example.com",
  "project": "docs-site",
  "env": "main",
  "sync": {
    "contentDir": "content",
    "scope": [
      { "prefix": "docs/" },
      { "prefix": "landing/", "locales": ["en-US", "de-DE"] }
    ]
  }
}
```

`sync.contentDir` defaults to `content`; `sync.scope` is the list the CMS design §7.1 defines and `sync/diff` and `sync/bulk` enforce. The SDK ignores the `sync` key (a one-line follow-up in `quillet-js`, so a site repo keeps one file for both tools). The SDK's `assets`, `cache`, `refs` and `retry` keys are ignored by the CLI in turn.

Precedence, highest first: command flags (`--api-url`, `--project`, `--env`, `--locale`), environment (`QUILLET_API_URL`, `QUILLET_PROJECT`, `QUILLET_ENV`, `QUILLET_LOCALE`), the file, defaults. A command that needs a project or environment and has none reports which flag, variable or file key would supply it, and exits 2.

## 4. Credentials

The CLI authenticates with a token and nothing else: a personal access token (§10.1) minted on the dashboard's Account page, or a project `cli` key minted on the Keys page, presented over HTTP basic. There is no password sign-in, no session cookie and no account registration in the CLI, by decision: a credential typed into a terminal or set in CI is always a token. `quillet login` only stores one. The same rule binds the MCP server when it comes: a token, never a password or a session.

- `quillet login [--api-url <url>] [--key-id <id>]` prompts for the key id and the secret (the secret is never echoed; with `--key-id` given and stdin not a TTY, the secret is read from stdin so CI can pipe it), verifies the pair with `GET /api/v1/auth/me`, and stores it.
- The store is `~/.quillet/credentials` (`QUILLET_HOME` overrides the directory), a JSON object keyed by API URL, written with mode `0600`, and refused on read if the file is group- or world-readable on POSIX:
  ```json
  { "https://cms.example.com": { "keyId": "qk_…", "secret": "qs_…", "savedAt": "2026-09-18T12:00:00Z" } }
  ```
- `quillet logout [--api-url]` removes one entry; `quillet whoami` prints what `auth/me` answers for the credential in force.
- `QUILLET_MANAGEMENT_KEY` as `keyId:secret` overrides the store. It is the variable the SDK's type generator already reads, so a site's CI sets it once. It is deliberately not `QUILLET_KEY_ID`, which in a site repo holds a delivery key the management API refuses with a 403.
- Resolution: `--key` flag (`keyId:secret`, for one-off use), else `QUILLET_MANAGEMENT_KEY`, else the store entry for the API URL in force. None → exit 4 with `Run quillet login for https://…`.
- The secret never appears in output, a log line, an error message or a URL. `api/errors.ts` redacts it from every envelope, as the SDK does.

Why tokens only: accounts that arrived through GitHub or Google have no password, closed registration makes that the common case, and a password in a pipeline is the wrong shape of secret. Why no browser flow yet: it needs a CMS route and a dashboard screen; personal tokens are the cheaper first step and serve automation equally.

**Fresh instances.** The intended deployment is a CMS container with its own MongoDB and a documentation site beside it, set up by Claude Code, with content deployed through this CLI (later an MCP server wraps the same API for interactive use; CI keeps the CLI; both use tokens only). On a fresh instance the first account and the first token are created on the dashboard, or by a CMS-side bootstrap that hands the deployment a token (an operator-provisioned token in the container's environment is the natural shape; a CMS follow-up, not a CLI concern). Neither the CLI nor the MCP server ever creates accounts or exchanges passwords.

## 5. The client, output, exit codes

### 5.1 Client

`openapi-fetch` over `api/schema.ts`, so every path, parameter and body is typed against the CMS contract. Basic auth on every request. Retries on 429 and 503 for idempotent methods only, honouring `Retry-After` up to five seconds, else 250 ms doubling, two attempts. `User-Agent: quillet-cli/<version>`.

Errors are one class tree: `CliError` with `exitCode`; `ApiError` beneath it carrying the API's `status`, the envelope's `error` code, `message`, `fields` from a 422 (dotted paths → messages, printed one per line as `  locale: Unknown locale.`) and the envelope's other fields as `details` — a 409 (`in_use`, `base_mismatch`, `conflict`) is an `ApiError` with exit code 3, a 404 one with exit code 1; `AuthError` (exit 4) for 401 and every 403; `UsageError` (exit 2) and `DecisionError` (exit 3) for the CLI's own refusals; `NetworkError` for a thrown fetch, naming only the origin.

### 5.2 Output

Human output on stdout: one line per item for lists, aligned columns when several fields matter, a key/value block for `show` commands, and a one-sentence summary for writes (`Published docs/intro (en-US) v4.`). Colour through `picocolors`, off when stdout is not a TTY or `NO_COLOR` is set. Progress for long walks (`pull`, `backup`) goes to stderr so `--json` output stays parseable.

`--json` prints, on stdout, the API's answer for a single-call command, or the command's own result object for composite ones (`diff`, `push`, `backup`), and nothing else. Errors are always JSON on stderr under `--json`: `{ "error": "<code>", "message": "…", "fields": {…} }`.

`--quiet` suppresses the summary line; `--verbose` prints each request's method, path and status to stderr (never a body, never a header).

### 5.3 Exit codes

| Code | Meaning |
|---|---|
| 0 | done |
| 1 | the API refused or something failed |
| 2 | usage: unknown command, bad flag, missing project or environment |
| 3 | a decision the data forces: `diff` found conflicts, `push` was refused for a stale base, an import committed only some environments |
| 4 | no credential, or the credential was refused |

### 5.4 Confirmation

Commands that delete, unpublish, revoke, remove a member, or restore ask `Delete docs/intro (en-US)? [y/N]` on a TTY. Without a TTY they refuse with exit 2 unless `--yes` is given. `--yes` never bypasses a 409: an in-use document stays refused.

## 6. Commands

Every command accepts the global flags `--api-url`, `--project`, `--env`, `--locale`, `--key`, `--json`, `--yes`, `--quiet`, `--verbose`. `<key>` is a document key like `docs/intro`. Locale defaults to the project's default, from the config's `locale` or the project.

| Command | Route(s) | Notes |
|---|---|---|
| `login`, `logout`, `whoami` | `auth/me` | §4 |
| `projects list` | `GET /projects` | |
| `projects show [slug]` | `GET /projects/:p` | defaults to the configured project |
| `envs list` | `GET /projects/:p/environments` | |
| `envs show <env>` | `GET …/environments/:env` | documents and keys counts |
| `envs create <key> [--name]`, `envs delete <env>` | `POST`/`DELETE …/environments` | owner routes: personal token only |
| `content list [prefix] [--type] [--all-locales]` | `GET …/documents` | pages through `cursor`; `--all-locales` repeats per project locale |
| `content get <key>` | `GET …/documents/*key` | body to stdout; `--meta` for the view without the body |
| `content put <key> --file <path> [--type] [--title --tags --schema --message]` | `PUT …/documents/*key` | type inferred from the file extension (`.json`, `.md`, `.txt`) unless given; `--if-match` sends the hash for a guarded save |
| `content delete <key>` | `DELETE …/documents/*key` | 409 `in_use` prints the referrers from `references/*key` |
| `content versions <key> [--limit]` | `GET …/versions/*key` | |
| `content restore <key> <version>` | `versions?bodies=1` then `PUT` | writes that version's body as a new draft with the message `Restored v<n>` |
| `content refs <key>` | `GET …/references/*key` | what points at this key |
| `content translations <key>` | `GET …/translations/*key` | every project locale: `source`, `missing`, `partial` or `translated`, what it still inherits, and its review state |
| `content review <key> --locale <l>` | `GET …/translations/*key` then `POST …/translations/*key/review` | records that the translation was read against the source's current version; a 409 means one of them moved |
| `content work-queue [--view] [--prefix] [--locale] [--schema] [--limit]` | `GET …/work-queue` | what is unfinished: unpublished changes, missing or partial translations, translations whose source moved on — the list an LLM or an editor works through |
| `publish <keys…> [--locale] [--impact]` | `GET …/publish-impact/*key` then `POST …/publish` | `--impact` prints what changes and exits without publishing; without it the impact is shown once before the confirmation on a TTY |
| `unpublish <keys…>` | `POST …/unpublish` | |
| `schemas list` | `GET …/schemas` | draft vs published versions, document counts |
| `schemas get <name>`, `schemas put <name> --file <schema.json> [--message]`, `schemas delete <name>` | `GET`/`PUT`/`DELETE …/documents/_schemas/<name>` | a component is a document under the reserved `_schemas/` folder; `put` writes the JSON Schema body as a draft, `delete` is refused with 409 `in_use` while anything is bound to it |
| `schemas validate <name> [--published]` | `POST …/schemas/:name/validate` | one line per failing document, exit 1 when any fail |
| `types [--out <file>] [--draft]` | `GET …/types` | identical behaviour to the SDK's generator: `If-None-Match` from the file's first line, `wrote` or `is up to date` |
| `assets list [--q --mime --folder --visibility]` | `GET /projects/:p/assets` | |
| `assets show <id>` | `GET …/assets/:id` | |
| `assets upload <file…> [--private] [--alt] [--folder <id\|path>]` | `POST …/assets` | multipart; several files sequentially; `--folder` accepts a folder id or a `/`-separated name path resolved through `folders list` |
| `assets update <id> [--name --alt --visibility --folder]` | `PATCH …/assets/:id` | |
| `assets delete <id>` | `DELETE …/assets/:id` | 409 `in_use` prints the documents using it (`assets/:id/references`) |
| `assets download <id> [--out]` | the `url` from `assets show` | streams the bytes; a private file uses the signed URL the API answered |
| `folders list`, `folders create <name> [--parent]`, `folders rename <id> <name>`, `folders delete <id>` | `/projects/:p/folders` | |
| `init`, `pull`, `push`, `diff`, `status` | `sync/diff`, `sync/bulk`, `documents` | §7 |
| `backup`, `restore` | many | §8 |

Keys follow the CMS's grammar in full: segments of lower-case letters, digits, dots, hyphens and underscores, plus the reserved shapes `_index` as a last segment (a folder's settings, `docs/_index`, or the root's `_index`), `_schemas/<name>` (a component) and `_singletons/<name>` (a singleton). Folder settings, components and singletons are therefore authored with the ordinary `content` commands and synced with the ordinary sync workflow; `schemas get|put|delete` are sugar over `_schemas/`.

**Why this surface is this wide.** The CLI is the authoring interface an LLM will drive: it must be able to create components, pages and folder settings, write and translate documents, mark translations reviewed, see what is unfinished, upload and organise files, and publish — everything the dashboard can do to content — with `--json` on every command and no interactive step under `--yes`. The documentation site's multilingual content will be produced this way.

A command on an owner route run with a key gets the API's own message (`This needs the owner role, which an API key never has.`) followed by one line from the CLI: `Sign in with a personal token to do this.` Exit 4.

## 7. Sync

Taken from the CMS design §7 as written; restated here only where the CLI has to decide something.

### 7.1 `init`

Writes the `sync` section into `.quilletrc` (creating the file with `apiUrl` and `project` from flags or prompts when it does not exist), creates `contentDir`, and runs `pull` for the declared scope. Refuses to run when `contentDir` already holds files outside the scope, naming them.

### 7.2 Layout

`<contentDir>/<key>.<locale>.<ext>` with `ext` `json`, `md` or `txt` by document type; a folder's `_index` at `<contentDir>/<folder>/_index.<locale>.json` (the root's at `<contentDir>/_index.<locale>.json`); components at `<contentDir>/_schemas/<name>.<locale>.json` and singletons at `<contentDir>/_singletons/<name>.<locale>.json`, so a scope of `_schemas/` syncs an environment's components like any other folder. `push` sends `_schemas/` documents in a batch of their own first, so bodies bound to a new component validate. A `json` file holds the body only; `title`, `order`, `tags`, `schema` and `searchable` live in a sidecar `<key>.<locale>.meta.json` when any of them is set, so a Markdown file stays a Markdown file. The content hash the lock and `sync/diff` use is the CMS's `contentHash` (`apps/api/src/documents/content-hash.ts`): sha256, hex, over the body serialised as canonical JSON — every object's keys sorted, arrays in their own order, `undefined` as the bare token `undefined`. `sync/layout.ts` reimplements exactly that, its unit test pins known bodies to known digests, and the integration suite asserts the local digest equals the API's `contentHash` for every pushed document. A `md` or `text` body is the string itself, hashed as a JSON string.

### 7.3 Lock

`quillet.lock`, committed, JSON, one entry per `key` and locale the checkout manages: `{ "version": 4, "hash": "<sha256>" }`, keys sorted, so a diff of the lock in a pull request reads. Written after every successful `pull` or `push`, from the API's answer, never from local computation alone.

### 7.4 `diff` and `status`

`diff` scans the content directory, hashes every file inside the scope, sends `{ scope, documents: [{ key, locale, hash, lockHash, lockVersion }] }` to `sync/diff`, and prints one line per document that is not `unchanged`, grouped by verdict, plus a summary. `status` is `diff` in short form. Files inside `contentDir` but outside the scope are listed as `ignored` with a warning, never sent. Exit 3 when any verdict is `conflict`, 0 otherwise.

### 7.5 `push`

Builds the plan from `diff`: `local-change` and `new-local` become upserts with `baseHash` from the lock (`null` for new), `missing-local` becomes a deletion only with `--allow-delete`, `conflict` refuses the whole push unless `--force` (which omits `baseHash`). Batches of at most 500 go to `sync/bulk` with the scope; a 409 `base_mismatch` prints the conflicts and exits 3 with nothing applied, which the API guarantees. `--dry-run` prints the plan and exits 0. A push produces drafts; `--publish` follows it with a `publish` of exactly the documents the push created or updated.

### 7.6 `pull`

Lists documents in the scope (`GET documents?prefix=` per prefix and locale, paged), fetches each body, writes files and the lock. A local file with `local-change` or `conflict` is left alone and reported unless `--force`. Deletions on the server inside the scope remove the local file only with `--force`; otherwise they are reported.

## 8. Backup and restore

### 8.1 Archive format, version 1

A directory, or a gzipped tar of one (`--dir` chooses; the default is `quillet-<project>-<YYYYMMDD-HHmmss>.tgz`). Everything is JSON except asset bytes. The format is stable and versioned so that the CMS import route (§10.2) can consume it unchanged.

```
manifest.json          { "format": 1, "cli": "<version>", "apiUrl", "project", "createdAt",
                         "counts": { "environments", "documents", "versions", "assets", "bytes" },
                         "skipped": [{ "what": "keys", "reason": "<the API's message>" }] }
project.json           ProjectView
environments.json      EnvironmentView[]
folders.json           FolderView[]
assets/index.json      AssetView[] with `url` removed, sorted by id
assets/<id>            the original bytes
envs/<env>/documents/<key>.<locale>.json
                       { "document": DocumentView, "published": <version number or null>,
                         "versions": [ { ...VersionView, "body": <content> }, … newest first ] }
```

### 8.2 `backup`

`quillet backup [--out <path>] [--dir] [--envs <a,b>] [--no-assets]`. Walks every environment (or the ones named), every project locale, every document the listing answers, plus the root's `_index` and every folder's `_index` (the listing hides them; fetched by key for the root and for each folder the keys imply, 404 tolerated — a folder that holds only its own `_index` and no document in any locale cannot be discovered through the API and is not archived) and every `_schemas/<name>` component (fetched by key for each name `schemas list` answers, whether or not the listing shows them), and every version with `bodies=1`, paging on `cursor`. Assets: the index, then each file's bytes through the URL the API answered, verified against `sha256` from the view; a mismatch fails the backup. Four requests in flight; ordering deterministic, so two backups of an unchanged project are byte-identical apart from `createdAt`. Needs `content:read`. Anything the credential cannot read is recorded in `skipped` and the backup still succeeds; the exit code is 0 and the summary says what was skipped.

### 8.3 `restore`

`quillet restore <archive> [--env <target>] [--publish] [--dry-run] [--as-drafts]` puts an archive back. With a CMS that has the import route (`quillet-cms` design `2026-09-18-quillet-project-import-design.md`), the default is **full fidelity**:

1. `POST /api/v1/projects/:project/import` with the archive's manifest, environments, folders, asset index and every environment's document records (gzip-encoded JSON). The answer names the import id and which asset bytes are needed and which the project already holds.
2. `PUT …/import/:id/assets/:assetId` for each needed asset, four at a time, resumable: `GET …/import/:id` says what is still missing, so an interrupted restore re-run with the same archive continues.
3. `POST …/import/:id/commit`. With `--env <target>`, the archive environment whose key matches the target — else the archive's default environment — is committed into `<target>`; without `--env`, every archive environment is committed into the target project's environment of the same key, all of which must exist and be empty (the command lists what is missing and exits 2 before staging). The counts and every server warning are printed; a 207 lists the failed environments and exits 3.

Keys, version numbers, content hashes, messages, authors, timestamps, asset ids and bytes, and publish pointers survive. `--dry-run` stages, prints what would be uploaded and committed, and aborts the import. `--publish` is refused unless `--as-drafts` is given (publish pointers come back as they were). A CMS without the route answers 404 to the stage call; the command says so and stops unless `--as-drafts` was given.

### 8.3.1 `restore --as-drafts` (lossy)

`quillet restore <archive> --as-drafts [--env <target>] [--publish] [--dry-run]` recreates the archive's content through the ordinary write routes:

1. Assets: for each entry in `assets/index.json`, find an existing asset in the target project with the same `sha256`; otherwise upload the bytes with the archived `name`, `alt` and `visibility`, into a folder of the same name path (created as needed). Record old id → new id.
2. Documents: for each document, take the newest version's body, rewrite every `{ "$asset": "<old>" }` to the new id, and push through `sync/bulk` in batches of 500 with no `baseHash` (a restore overwrites) and no scope. `title`, `order`, `tags`, `schema`, `searchable` and `message: "Restored from backup <createdAt>"` come from the archived view.
3. With `--publish`, publish every document whose archived `published` was non-null.

Before doing anything it prints what will be created, updated and uploaded, and the sentence *"Version history, asset ids and timestamps are not restored by this command."*, then asks unless `--yes`. `--dry-run` stops after the plan. Environments, folders' ids, keys and members are not restored. Needs `content:write` (and `content:publish` for `--publish`).

## 9. Repository, tooling, testing

Tooling as the SDK's: TypeScript 6 strict NodeNext, ESM, `tsc` to `dist/`, Vitest, ESLint and Prettier with the CMS's rules, `.nvmrc` 26, `engines >=22.12`, GitHub Actions on Node 22 and 26 with publish on a `v*` tag, `openapi.json` copied from the CMS and `src/api/schema.ts` generated and committed.

Tests:

- Unit: config precedence and the `sync` section; the credentials store (mode, refusal of a readable file, override order); the client (auth header, retries, error mapping, redaction, `fields` printing); output (tables, `--json` purity: nothing but JSON on stdout); layout (key ↔ path both ways, extensions, `_index`, the sidecar); lock (sorted, round trip); diff planning (every verdict → action, `--allow-delete`, `--force`); push batching and 409 handling; the archive (write, read, tar and dir, manifest counts); restore planning (asset dedupe by sha256, pointer rewrite at any depth, publish set).
- Commands: `run(argv, io)` per group with a fake API answering recorded envelopes; every command's happy path, its `--json` output, its exit code on 401/403/404/409/422, and confirmation with and without a TTY.
- Integration, gated by `QUILLET_SMOKE_URL`, `QUILLET_SMOKE_PROJECT` and `QUILLET_SMOKE_MANAGEMENT_KEY`: `login` from stdin, `init` in a temp dir, `push` of two documents and an asset, `publish`, `diff` clean, `backup` to a tgz, `restore --dry-run` into a second environment named by `QUILLET_SMOKE_RESTORE_ENV`, then a real restore and a `diff` that reads clean.

## 10. CMS follow-ups this design depends on

### 10.1 Personal tokens

The management API refuses every owner-only route to a key by design (`OWNER_IS_A_PERSON`). `envs create|delete` therefore needs a credential that *is* a person: a personal access token, minted by a signed-in user for themselves on an Account page, acting with that user's roles everywhere, revocable, optionally expiring, presented over HTTP basic like a key. The CLI's credential code accepts it unchanged (`login` stores it the same way). Designed separately in `quillet-cms`.

### 10.2 Import route

`restore` in §8.3 is lossy. A CMS route that takes the §8.1 archive and recreates a project with its asset ids, version history, timestamps and publish pointers is the full-fidelity restore. The archive format is frozen at version 1 so that the route and the CLI's `backup` agree. Designed separately in `quillet-cms`; until it ships, `restore` prints its lossy sentence.

## 11. Decisions

| Decision | Chosen | Rejected | Why |
|---|---|---|---|
| Relationship to the SDK | Independent package, shared conventions | Depend on `@quillet/sdk`; a shared core package | Different API, credential and lifecycle; the real overlap is ~250 lines |
| Command tree | `commander`, one file per group | oclif; a generated API mirror | Right size for ~40 commands; sync and backup are bespoke either way |
| Credential | A token only (personal token or `cli` key) via `login` store or `QUILLET_MANAGEMENT_KEY` | Password login; registration; browser flow | Decided: the CLI (and the MCP server later) always uses auth tokens; OAuth accounts have no password; the variable already exists in the SDK's typegen |
| Config file | The SDK's `.quilletrc` plus a `sync` section | A CLI-only file | One file per site repo; the SDK ignores the section |
| Owner routes | Ship the commands; require a personal token | Drop them; session login | Full control was the ask; tokens are the CMS change that makes it true |
| Backup | Portable archive through the API | mongodump and bucket sync | Works anywhere with an API key; operators keep their own infrastructure backups |
| Restore | Lossy now, import route later | Wait for the import route | A usable restore today; the format is frozen so nothing is thrown away |
| Sidecar for metadata | `<key>.<locale>.meta.json` | Front matter in Markdown | A Markdown file stays valid Markdown and a JSON file stays the body |
