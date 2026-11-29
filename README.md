# @quilletcms/cli

The command line for [Quillet](https://github.com/quilletcms/quillet-cms). It reads and writes
content, publishes it, manages components, files and folders, generates TypeScript types, keeps a
folder of a repository in sync with an environment, and takes backups — everything over the
management API (`/api/v1`), with `--json` on every command. Node 22.13+ (developed on 26).

```bash
npm install -g @quilletcms/cli
# or, in a repository
npm install --save-dev @quilletcms/cli && npx quillet --help
```

The CLI works **inside a project that already exists**. Creating projects, inviting people and
minting API keys are decisions a person makes on the dashboard; this tool is handed a credential
and operates the project's data.

## Sign in

Quillet authenticates the command line with a token and nothing else — a **personal access token**
minted on the dashboard's Account page, or a project **`cli` key** minted on its Keys page. There
is no password sign-in and no registration here.

```bash
quillet login --api-url https://cms.example.com     # prompts for the id and the secret
quillet whoami
quillet logout --api-url https://cms.example.com
```

`auth/me` answers for whoever the credential belongs to, so `whoami` prints either a person or a
key:

```
Ann Lee (ann@example.com) at https://cms.example.com (via token)
cli key qk_7f3 "deploy" on project acme, env main, scopes content:read, content:write at https://cms.example.com
```

The pair is verified against `auth/me` before anything is stored. The store is
`~/.quillet/credentials` (`QUILLET_HOME` moves the directory), written `0600` and refused if it is
group- or world-readable. The secret never appears in output, in an error message or in a URL.
An `http://` API URL works, for a CMS on a network of your own, but anywhere but `localhost` it
prints a warning: every request carries the key, and over plain http it crosses the network
unencrypted.

In CI, set `QUILLET_MANAGEMENT_KEY` to `<keyId>:<secret>` instead of logging in; `--key` does the
same for one run. Resolution is `--key`, then `QUILLET_MANAGEMENT_KEY`, then the store entry for
the API URL in force. With none of them, the command exits 4 and says which to set. Prefer the
variable to `--key` outside a throwaway shell: an argument is visible to `ps` and kept in shell
history.

Which token you need depends on the command: `envs create` and `envs delete` are owner routes, and
an API key is refused them by design with `This needs the owner role, which an API key never has.`
followed by `Sign in with a personal token to do this.` Everything else works with a `cli` key
holding the right scopes (`content:read`, `content:write`, `content:publish`, `assets:private`).

## Configure

The CLI reads the **same `.quilletrc` as the SDK** — one file per repository — and adds a `sync`
section the SDK ignores:

```json
{
  "apiUrl": "https://cms.example.com",
  "project": "docs-site",
  "env": "main",
  "locale": "en-US",
  "sync": {
    "contentDir": "content",
    "scope": [{ "prefix": "docs/" }, { "prefix": "landing/", "locales": ["en-US", "de-DE"] }]
  }
}
```

`.quilletrc`, `.quilletrc.json` or `quillet.config.{js,mjs,ts}`, found by walking up from the
working directory, or the file `QUILLET_CONFIG` names. Any string may hold `${VAR}`; a credential
variable in the file is refused. A scope prefix is a folder path in the CMS's own key grammar —
lowercase segments of letters, digits, dots, dashes and underscores — and the reserved
`_schemas/`, `_singletons/` and `_lakes/` are prefixes like any other.

Precedence, highest first: flags (`--api-url`, `--project`, `--env`, `--locale`), environment
(`QUILLET_API_URL`, `QUILLET_PROJECT`, `QUILLET_ENV`, `QUILLET_LOCALE`), the file, defaults. A
command that needs a project or an environment and has none names the flag, the variable and the
file key that would supply it, and exits 2.

## The commands

Every command takes the global flags `--api-url`, `--project`, `--env`, `--locale`, `--key`,
`--json`, `--yes`, `--quiet` and `--verbose`. `quillet <group> --help` prints the rest.

| Group      | One example                                                              |
| ---------- | ------------------------------------------------------------------------ |
| sign in    | `quillet whoami`                                                         |
| `projects` | `quillet projects show`                                                  |
| `envs`     | `quillet envs create staging`                                            |
| `content`  | `quillet content put docs/intro --file intro.md --message "First draft"` |
| `publish`  | `quillet publish docs/intro docs/guides/_index`                          |
| `schemas`  | `quillet schemas put hero --file hero.schema.json`                       |
| `types`    | `quillet types --out src/quillet.d.ts`                                   |
| `assets`   | `quillet assets upload hero.png --folder docs/images`                    |
| `folders`  | `quillet folders list`                                                   |
| sync       | `quillet push --publish`                                                 |
| `backup`   | `quillet backup --dir --out ./snapshot`                                  |

Some details worth knowing before you reach for `--help`:

- A document key is a path like `docs/intro`. Folder settings (`docs/_index`), components
  (`_schemas/hero`) and singletons (`_singletons/nav`) are documents too, written with the same
  `content` commands; `schemas get|put|delete` is sugar over `_schemas/`. Data lakes
  (`_lakes/site`) are `json` documents too: one flat object in the project's default locale
  whose property names are dotted paths and whose values are `{ "$ref" }`s —
  `{ "errors.card-declined": { "$ref": "errors/card-declined" } }` — edited with the same
  `content` commands; there is no lake command. The API checks the paths on push and delivers
  the lake as the nested object they describe; the file stays flat.
  `content list` hides folder settings the way the dashboard's tree does — `--include-index`
  lists them too.
- `content restore <key> <version>` takes the version as a **positional argument** —
  `--version` belongs to the program itself. It writes the old body back as a new draft
  and says so; `--publish` makes that draft live in the same run.
- `publish` shows what else changes before it asks; `--impact` prints that and stops. Publishing
  one document, what its preflight would refuse is refused before anything is sent; in a batch the
  preflight warns and the publish decides, since the batch is validated as one release.
- `content translations <key>` says how complete every locale is, `content work-queue` lists what
  is unfinished, and `content review <key> --locale de-DE` records that a translation was read.
- `assets upload --folder` takes a folder id or a `/`-separated path of folder names.
- Deleting, unpublishing and restoring ask first on a terminal; off one they need `--yes`.

## Sync a repository with an environment

```bash
quillet init --scope docs/ --content-dir content   # writes the sync section, then pulls
quillet status                                     # the one-line form of diff
quillet diff                                       # what moved, and where
quillet push --publish                             # send local changes, publish what changed
quillet pull                                       # bring the working copy up to the server
```

`init` is idempotent: run in a repository that already has a `sync` section it keeps the section,
says `Using the sync section already in .quilletrc.` on stderr and goes on to the pull, so a fresh
checkout still gets its `quillet.lock`. A flag that disagrees with the section is refused and names
the value that does: `Already set up with contentDir "content"; you passed --content-dir
seed/content. Edit sync in .quilletrc.`

**Layout.** `<contentDir>/<key>.<locale>.<ext>`, with `ext` `json`, `md` or `txt` by document
type. A folder's settings live at `<contentDir>/<folder>/_index.<locale>.json` (the root's at
`<contentDir>/_index.<locale>.json`), components at `<contentDir>/_schemas/<name>.<locale>.json`,
singletons at `<contentDir>/_singletons/<name>.<locale>.json`, and data lakes at
`<contentDir>/_lakes/<name>.<locale>.json` — the default locale only, since a lake has no
translations. A `json` file holds the body and nothing else; `title`, `order`, `tags`, `schema`
and `searchable` live in a sidecar `<key>.<locale>.meta.json` beside it, so a Markdown file stays
valid Markdown.

A sync scope names folders, so it never carries the root's own settings; manage that document
with `content put _index` (and read it with `content get _index`) instead.

**The lock.** `quillet.lock` records the version and content hash of every document the checkout
manages, written from the server's answer after every `pull` and `push`. Commit it: it is what
lets `diff` tell "I changed this" from "somebody else did", and a diff of it in a pull request
reads.

**Conflicts.** A document that moved on both sides is a `conflict`: `diff` lists it and exits 3,
and `push` refuses the whole batch rather than half-applying it. Resolve it by pulling
(`pull --force` takes the server's copy) or by pushing yours with `push --force`, which names no
base. `push --dry-run` prints the plan — `+ create`, `~ update`, `- delete`, `! conflict`,
`. skipped` — and does nothing. Deletions are never sent unless you ask with `--allow-delete`.

Because the CMS hashes a document's **body**, an edit to a sidecar alone is invisible to the
server's diff; the CLI compares it against the lock instead and says so, and tells you whether the
push you are about to run carries it.

## Backup and restore

```bash
quillet backup                              # quillet-<project>-<YYYYMMDD-HHmmss>.tgz
quillet backup --dir --out ./snapshot       # a directory instead
quillet backup --envs main,staging --no-assets
quillet restore ./snapshot --env staging --dry-run
quillet restore ./snapshot                           # every archived environment into its own
quillet restore ./snapshot --env staging --as-drafts --publish
```

A backup walks every environment (or the ones `--envs` names), every locale, every document
including folder settings and components, every version with its body, and every file's bytes,
verified against the sha256 the API answered. The format is a frozen version 1 archive, and two
backups of an unchanged project are byte-identical apart from `createdAt`.

A backup holds drafts and private files, so it is written for its owner alone (`0600` for a `.tgz`,
`0700` for a directory). It is built beside its target as `<target>.<hex>.partial` and renamed
over it only once complete, so a failed or interrupted run keeps the backup that was there; a
Ctrl-C also removes the plain copy staged under the temporary directory.

A folder that holds nothing but its `_index` is archived too, against a CMS from 2026-09-19 or
later: the backup asks the listing to include folder settings, which the dashboard's own listing
hides. Against an older CMS the flag is ignored, and such a folder is still not archived — no key
implies it, so there is nothing else to find it by.

API keys and members are **not** exported: they are managed on the dashboard, and the manifest's
`skipped` list says so.

`restore` is **full fidelity**. It stages the archive's metadata in one gzipped request, uploads
the bytes of the files the project does not already hold — four at a time, resumable within the
run — and commits one transaction per environment. Keys, version numbers, content hashes, messages,
authors, timestamps, asset ids and bytes, and publish pointers come back as they were, so
`--publish` is not needed and is refused: whatever was live is live again.

`--env <target>` restores one environment: the archive's environment of that key when it has one,
else the archive's default, written into `<target>`. The flag and only the flag — a `QUILLET_ENV`
or a `.quilletrc` `env` says where the rest of the CLI works and never narrows a full-fidelity restore (`--as-drafts` targets one environment and reads `--env`, `QUILLET_ENV` or the file's `env` like every other command). Without
`--env`, every archived environment is
restored into the environment of its own name, and the command lists any the project has not got
and stops before staging anything. **Every target environment must be empty** — an import
reproduces a state rather than merging into one. `--dry-run` stages, prints what would be uploaded
and committed, and throws the staged import away. Documents the schemas now in force would refuse
are restored anyway and reported as warnings on stderr; if one environment's transaction fails the
others still commit, the failures are named, and the exit code is 3.

Restoring into one environment asks `auth/me` first, so a `cli` key minted for another environment
is refused before anything is staged, with
`This key is bound to <env>; restoring into <target> needs a project-wide cli key or a personal token.`
and exit 4. A personal token and a project-wide key go straight through, on both paths.

`--as-drafts` is the fallback for a CMS without the import route, and is lossy:

> Version history and timestamps are not restored by this command, and every file is given a new
> asset id; the asset URLs in Markdown bodies are rewritten to those ids and to this project's slug.

It matches files by sha256 and uploads only what is missing, rebuilds the folder name paths it
needs, and writes the newest archived body of every document as a new draft (`--publish` publishes
what the archive had published).

A file keeps its bytes and loses its id, so a body that names one by URL —
`/d/v1/<slug>/assets/<id>`, with or without an origin in front of it, which is how a Markdown image
points at a file — is rewritten to the id the target now holds and to the target's own slug, always
in the relative form and with any query string left as it was. A URL naming another project is left
alone, and so is one naming a file the archive did not carry: those are counted and the summary
says `<n> asset references could not be rewritten.` An archive written before backups recorded the
project's slug has no slug to rewrite from, and its URLs keep the slug they have while their ids
are rewritten. It writes into the environment `--env` names, taking the archive's
environment of the same key when it has one, else the archive's default. A CMS with no import route
says so and stops unless `--as-drafts` was given.

## `--json` and exit codes

`--json` prints, on stdout, the API's answer for a single-call command or the command's own result
object for a composite one (`diff`, `push`, `backup`), and nothing else — progress and warnings go
to stderr. An error under `--json` is `{ "error": …, "message": …, "fields": …, "hint": <optional, e.g. the personal-token sentence> }` on stderr.
`--quiet` drops the summary line; `--verbose` logs each request's method, path and status.

`quillet help --json` describes the command tree itself rather than a result: every command with
its arguments, its own options, and the nine global flags listed once at the root beside the
version, so a script or a model can read the surface without parsing prose. `quillet help <name>`
scopes it to one group or command (`quillet help content put --json`), and without `--json` it
prints the same help `--help` does.

```sh
quillet help --json | jq '.commands[] | .name'
```

| Code | Meaning                                                                                     |
| ---- | ------------------------------------------------------------------------------------------- |
| 0    | done                                                                                        |
| 1    | the API refused, or something failed                                                        |
| 2    | usage: unknown command, bad flag, missing project or environment, no terminal to confirm on |
| 3    | a decision the data forces: conflicts, a stale base                                         |
| 4    | no credential, or the credential was refused                                                |

## In CI

```yaml
- run: npx quillet diff --json
  env:
    QUILLET_MANAGEMENT_KEY: ${{ secrets.QUILLET_MANAGEMENT_KEY }}
```

Nothing prompts when a flag or a variable says it, `--yes` stands in for every confirmation, and
`diff` exiting 3 is the signal that a human has to look. A `cli` key with `content:read`,
`content:write` and `content:publish` is enough for the whole sync workflow.

## Two CMS prerequisites

- **Personal access tokens** (CMS §10.1) are what `envs create` and `envs delete` need: the
  management API refuses every owner-only route to an API key by design. With a CMS that has them,
  `quillet login` stores one exactly like a key.
- **The import route** (CMS §10.2) is what `restore` uses. Against a CMS without it, `restore` says
  so and stops; `--as-drafts` is the lossy path that works anywhere. The archive format is frozen at
  version 1, so nothing taken by an older CLI is thrown away.

## Development

```bash
nvm use && npm install
npm test                                          # unit and command tests; nothing touches the network
npm run lint && npm run typecheck && npm run build
npm run api:sync                                  # refresh openapi.json and the wire types from the CMS
```

The integration suite runs only when `QUILLET_SMOKE_URL`, `QUILLET_SMOKE_PROJECT`,
`QUILLET_SMOKE_MANAGEMENT_KEY` and `QUILLET_SMOKE_RESTORE_ENV` are all set; without them it prints
one line and skips.

### Releasing

A release is cut from `main` by the `release` workflow, run by hand:

```bash
gh workflow run release.yml -f bump=patch          # or minor, major
gh workflow run release.yml -f version=0.1.0       # an exact version, such as the first one
gh workflow run release.yml -f dry_run=true        # check, build and pack; push nothing
```

It runs the checks, sets the version in `package.json`, commits it to `main`, tags it `v<version>`,
publishes that tag to npm and opens a GitHub release with notes from the commits since the last
tag. It stops before tagging if the tag or the npm version already exists, or if the `NPM_TOKEN`
repository secret is not set.

Nothing publishes on its own: pushing a tag starts no workflow. To publish a tag that exists
already, such as one whose publish failed, run `gh workflow run publish.yml -f tag=v0.1.0`.

## License

MIT
