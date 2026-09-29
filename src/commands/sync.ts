import { mkdirSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import type { Command } from 'commander'
import { must } from '../api/client.js'
import { DecisionError, UsageError } from '../api/errors.js'
import {
  requireApiUrl,
  requireEnv,
  requireProject,
  requireSync,
  writeConfigFile,
  type Config,
  type SyncConfig,
  type SyncScope,
} from '../config.js'
import type { CommandGroup, Context } from '../main.js'
import { diff, type DiffEntry, type DiffReport, type Verdict } from '../sync/diff.js'
import { scanLocal, validPrefix } from '../sync/layout.js'
import { readLock, writeLock } from '../sync/lock.js'
import { plan, push as pushPlan, type PushPlan } from '../sync/push.js'
import { pull as pullDocuments } from '../sync/pull.js'

/** The order `diff` reads in: what needs a decision, then local work, then the server's. */
const GROUPS: Array<[Verdict, string]> = [
  ['conflict', 'Changed on both sides'],
  ['local-change', 'Changed locally'],
  ['new-local', 'New locally'],
  ['missing-local', 'Deleted locally'],
  ['remote-change', 'Changed on the server'],
  ['remote-new', 'New on the server'],
]

/** At most this many documents in one `publish` call. */
const PUBLISH_BATCH = 200

/** Where this checkout keeps its content and its lock: beside the config file. */
function place(ctx: Context) {
  const config = ctx.config()
  const sync = requireSync(config)
  const root = config.file ? dirname(config.file) : ctx.io.cwd
  return { sync, root, contentDir: resolve(root, sync.contentDir), lock: readLock(root) }
}

const one = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`

function summarise(report: DiffReport): string {
  const c = report.counts
  const local = c['local-change'] + c['new-local'] + c['missing-local']
  const remote = c['remote-change'] + c['remote-new']
  return `${local} changed locally, ${remote} on the server, ${one(c.conflict, 'conflict')}, ${c.unchanged} unchanged.`
}

const idOf = (e: { key: string; locale: string }) => `${e.key}\t${e.locale}`

/**
 * What `plan()` carries with no flags, for `diff` and `status`, which have none.
 *
 * They cannot ask the plan itself: building one reads and parses every changed file,
 * which is work a read-only command has no business doing and a refusal it has no
 * business raising. This mirrors the three verdicts `plan()` upserts by default.
 */
const carriedByDefault = (entry: DiffEntry): boolean =>
  entry.status === 'unchanged' || entry.status === 'local-change' || entry.status === 'new-local'

/**
 * The one thing a hash comparison cannot see.
 *
 * The CMS hashes a document's body and nothing else, so an edit to a sidecar is
 * invisible to `sync/diff`. The CLI compares it against the lock and says so — and
 * says whether this push will actually carry it.
 *
 * `carries` answers that, and `push` answers it from the plan it is about to send,
 * not from the verdict: `--force` turns a conflict into an upsert, and a `new-local`
 * document goes up like any other, so a rule read off the status alone tells people
 * their metadata is staying behind when it is on its way.
 */
function metaNotes(
  entries: DiffEntry[],
  carries: (entry: DiffEntry) => boolean = carriedByDefault,
): Array<{ entry: DiffEntry; note: string; sent: boolean }> {
  return entries
    .filter((entry) => entry.metaChanged)
    .map((entry) => {
      const sent = carries(entry)
      const where = `${entry.key} (${entry.locale})`
      return {
        entry,
        sent,
        note: sent
          ? `${where}: the sidecar changed — push sends it with the body, and a field removed from it is cleared on the server`
          : `${where}: the sidecar changed, but the document is ${entry.status} — pull and resolve it first, or push --force, or the metadata edit stays here`,
      }
    })
}

function warnMeta(ctx: Context, notes: ReturnType<typeof metaNotes>): void {
  if (ctx.flags.json) return
  for (const { note } of notes) ctx.out.warn(note)
}

/** Every locale the project has, for a scope entry that narrows to none of its own. */
async function projectLocales(ctx: Context): Promise<string[]> {
  const view = must(
    await ctx.api().GET('/api/v1/projects/{project}', {
      params: { path: { project: ctx.project() } },
    }),
  )
  return view.locales
}

/** The diff every sync command starts from. */
async function report(ctx: Context) {
  const at = place(ctx)
  const found = await diff(
    ctx.api(),
    ctx.project(),
    ctx.env(),
    at.contentDir,
    at.sync.scope,
    at.lock,
  )
  return { ...at, report: found }
}

function warnIgnored(ctx: Context, root: string, ignored: string[]): void {
  if (ctx.flags.json || !ignored.length) return
  for (const path of ignored) {
    ctx.out.warn(`ignored (outside the scope): ${relative(root, path)}`)
  }
}

/** Asks on a terminal, or reports which flag, variable or file key would have said it. */
async function askFor(
  ctx: Context,
  question: string,
  fallback: (c: Config) => string,
): Promise<string> {
  if (!ctx.io.isTTY) return fallback(ctx.config())
  return (await ctx.io.prompt({ message: question })).trim()
}

/** A folder path the scope can hold: always slash-terminated. */
const asPrefix = (raw: string) => (raw.endsWith('/') ? raw : `${raw}/`)

/** The comma-separated list a flag carries, trimmed, with the empties dropped. */
const listOf = (raw: string | undefined): string[] =>
  raw
    ?.split(',')
    .map((item) => item.trim())
    .filter(Boolean) ?? []

const conflict = (held: string, flag: string, passed: string) =>
  new UsageError(
    `Already set up with ${held}; you passed ${flag} ${passed}. Edit sync in .quilletrc.`,
  )

/**
 * What the flags say, measured against the section that is already there.
 *
 * `init` run a second time is usually somebody making sure — a fresh checkout, a
 * half-finished setup, the line out of the README again — so a flag that says what
 * the section already says is no argument at all. A flag that says something else is,
 * and the refusal names the value that disagrees rather than the command.
 */
function assertSaysTheSame(
  sync: SyncConfig,
  options: { contentDir?: string; scope?: string[]; locales?: string },
): void {
  if (options.contentDir !== undefined && options.contentDir !== sync.contentDir) {
    throw conflict(`contentDir "${sync.contentDir}"`, '--content-dir', options.contentDir)
  }
  const held = sync.scope.map((entry) => entry.prefix)
  const asked = (options.scope ?? []).map((raw) => asPrefix(raw.trim()))
  if (asked.length && asked.join(', ') !== held.join(', ')) {
    throw conflict(`scope "${held.join(', ')}"`, '--scope', asked.join(' '))
  }
  const locales = listOf(options.locales)
  if (locales.length) {
    const same = sync.scope.every((entry) => (entry.locales ?? []).join(',') === locales.join(','))
    if (!same) {
      const heldLocales = [...new Set(sync.scope.flatMap((entry) => entry.locales ?? []))]
      const what = heldLocales.length ? `locales "${heldLocales.join(', ')}"` : 'every locale'
      throw conflict(what, '--locales', locales.join(','))
    }
  }
}

async function init(
  ctx: Context,
  options: { contentDir?: string; scope?: string[]; locales?: string },
): Promise<void> {
  const config = ctx.config()
  // Setting up twice writes nothing the second time, but the pull still runs: what
  // `init` leaves behind is a section *and* a lock, and a checkout that has the one
  // without the other is exactly what running it again is for.
  if (config.sync) {
    assertSaysTheSame(config.sync, options)
    ctx.out.warn('Using the sync section already in .quilletrc.')
    return pull(ctx, { force: false })
  }
  const file = config.file ?? join(ctx.io.cwd, '.quilletrc')

  const apiUrl = config.apiUrl ?? (await askFor(ctx, 'The CMS to talk to', requireApiUrl))
  const project = config.project ?? (await askFor(ctx, 'The project slug', requireProject))
  const env = config.env ?? (await askFor(ctx, 'The environment key', requireEnv))
  const asked =
    options.scope && options.scope.length
      ? options.scope
      : (
          await askFor(ctx, 'The folders this repository manages, comma separated', () => {
            throw new UsageError('Which folders should this repository manage? Pass --scope docs/.')
          })
        ).split(',')
  const prefixes = asked.map((raw) => asPrefix(raw.trim())).filter((p) => p !== '/')
  if (!prefixes.length) {
    throw new UsageError('Which folders should this repository manage? Pass --scope docs/.')
  }
  // Checked before it is written: a prefix the loader will refuse turns every later
  // command in this repository into a config error nobody asked for.
  for (const prefix of prefixes) {
    if (!validPrefix(prefix)) {
      throw new UsageError(
        `--scope ${prefix} is not a folder path — use lowercase segments like docs/ or docs/guides/`,
      )
    }
  }
  const locales = listOf(options.locales)
  const scope: SyncScope[] = prefixes.map((prefix) => ({
    prefix,
    ...(locales.length ? { locales } : {}),
  }))
  const contentDir = options.contentDir ?? 'content'
  const absolute = resolve(dirname(file), contentDir)

  // A directory that already holds content this scope does not cover is somebody's
  // work: naming it is the only safe thing to do with it.
  const strays = scanLocal(absolute, scope).ignored
  if (strays.length) {
    throw new UsageError(
      [
        `${contentDir} already holds files outside the scope this would manage:`,
        ...strays.map((path) => `  ${relative(dirname(file), path)}`),
        'Move them, or widen --scope.',
      ].join('\n'),
    )
  }

  writeConfigFile(file, { apiUrl, project, env, sync: { contentDir, scope } })
  mkdirSync(absolute, { recursive: true })
  // The config was read before this command wrote it; the rest of the run reads what
  // was just written rather than the file it started from.
  Object.assign(config, { apiUrl, project, env, sync: { contentDir, scope } })
  await pull(ctx, { force: false }, `Set up ${relative(ctx.io.cwd, file) || '.quilletrc'}.`)
}

async function runDiff(ctx: Context): Promise<void> {
  const { report: found, root } = await report(ctx)
  if (ctx.flags.json) ctx.out.json(found)
  else {
    for (const [verdict, label] of GROUPS) {
      const lines = found.entries.filter((e) => e.status === verdict)
      if (!lines.length) continue
      ctx.out.text(`${label}:\n`)
      for (const entry of lines) ctx.out.text(`  ${entry.key} (${entry.locale})\n`)
    }
  }
  warnIgnored(ctx, root, found.ignored)
  warnMeta(ctx, metaNotes(found.entries))
  if (!ctx.flags.json) ctx.out.done(summarise(found))
  if (found.counts.conflict) {
    throw new DecisionError(
      `${one(found.counts.conflict, 'document')} changed on both sides. Pull, resolve, or push --force.`,
    )
  }
}

async function status(ctx: Context): Promise<void> {
  const { report: found } = await report(ctx)
  warnMeta(ctx, metaNotes(found.entries))
  ctx.out.done(summarise(found), found.counts)
  if (found.counts.conflict) {
    throw new DecisionError(
      `${one(found.counts.conflict, 'document')} changed on both sides. Run quillet diff.`,
    )
  }
}

/** `+ create`, `~ update`, `- delete`, `! conflict`, `. skipped`, as §7.5 prints them. */
function printPlan(ctx: Context, planned: PushPlan, found: DiffReport): void {
  const status = new Map(found.entries.map((e) => [idOf(e), e.status]))
  for (const upsert of planned.upserts) {
    const was = status.get(idOf(upsert))
    const verb = was === 'new-local' ? '+ create' : '~ update'
    ctx.out.text(`${verb} ${upsert.key} (${upsert.locale})\n`)
  }
  for (const deletion of planned.deletions) {
    ctx.out.text(`- delete ${deletion.key} (${deletion.locale})\n`)
  }
  for (const entry of planned.conflicts) {
    ctx.out.text(`! conflict ${entry.key} (${entry.locale})\n`)
  }
  for (const entry of planned.skipped) {
    ctx.out.text(`. skipped ${entry.key} (${entry.locale})\n`)
  }
}

async function push(
  ctx: Context,
  options: { dryRun?: boolean; force?: boolean; allowDelete?: boolean; publish?: boolean },
): Promise<void> {
  const { report: found, root, contentDir, sync, lock } = await report(ctx)
  const planned = plan(found, contentDir, {
    allowDelete: options.allowDelete === true,
    force: options.force === true,
  })
  warnIgnored(ctx, root, found.ignored)
  // Only the ones this push will not carry: somebody running `push` straight off
  // should not be told nothing about a metadata edit that is staying put. What it
  // carries is the plan above, flags and all.
  const going = new Set(planned.upserts.map(idOf))
  warnMeta(
    ctx,
    metaNotes(found.entries, (entry) => going.has(idOf(entry))).filter((note) => !note.sent),
  )

  if (options.dryRun) {
    if (ctx.flags.json) return ctx.out.json(planned)
    printPlan(ctx, planned, found)
    return ctx.out.done(
      `${one(planned.upserts.length, 'document')} to write, ${planned.deletions.length} to delete, ${planned.conflicts.length} to resolve.`,
    )
  }

  // Every batch is its own transaction, so the lock is written as each one lands:
  // a push that fails on its third batch has really written the first two.
  const outcome = await pushPlan(
    ctx.api(),
    ctx.project(),
    ctx.env(),
    sync.scope,
    planned,
    lock,
    (written) => writeLock(root, written),
  )

  const live = outcome.results.filter((r) => r.status === 'created' || r.status === 'updated')
  const published: Array<{ key: string; locale: string }> = []
  if (options.publish && live.length) {
    for (let i = 0; i < live.length; i += PUBLISH_BATCH) {
      const documents = live
        .slice(i, i + PUBLISH_BATCH)
        .map((r) => ({ key: r.key, locale: r.locale }))
      must(
        await ctx.api().POST('/api/v1/projects/{project}/envs/{env}/publish', {
          params: { path: { project: ctx.project(), env: ctx.env() } },
          body: { documents },
        }),
      )
      published.push(...documents)
    }
  }

  if (ctx.flags.json) return ctx.out.json({ results: outcome.results, published })
  for (const r of outcome.results) ctx.out.text(`${r.status} ${r.key} (${r.locale})\n`)
  ctx.out.done(
    `Pushed ${one(outcome.results.length, 'document')}${published.length ? `, published ${published.length}` : ''}.`,
  )
}

async function pull(ctx: Context, options: { force?: boolean }, prelude?: string): Promise<void> {
  const { sync, root, contentDir, lock } = place(ctx)
  const locales = sync.scope.every((entry) => entry.locales?.length)
    ? []
    : await projectLocales(ctx)
  const out = await pullDocuments(
    ctx.api(),
    ctx.project(),
    ctx.env(),
    contentDir,
    sync.scope,
    locales,
    lock,
    { force: options.force === true },
  )
  writeLock(root, out.lock)
  if (ctx.flags.json) {
    return ctx.out.json({
      written: out.written,
      kept: out.kept,
      removed: out.removed,
      problems: out.problems,
    })
  }
  for (const problem of out.problems) ctx.out.warn(problem)
  for (const path of out.written) ctx.out.text(`wrote ${relative(root, path)}\n`)
  for (const entry of out.kept) {
    ctx.out.text(`kept ${entry.key} (${entry.locale}) — ${entry.status}\n`)
  }
  // The verdict is about the body: a sidecar kept alongside it needs saying too, in
  // the same words `diff` and `push` use for it.
  warnMeta(ctx, metaNotes(out.kept))
  for (const path of out.removed) ctx.out.text(`removed ${relative(root, path)}\n`)
  ctx.out.done(
    `${prelude ? `${prelude} ` : ''}Wrote ${out.written.length}, kept ${out.kept.length}, removed ${out.removed.length}.`,
  )
}

/** `init`, `pull`, `push`, `diff` and `status`: the whole of spec §7. */
export const sync: CommandGroup = {
  register(program: Command, ctx: Context) {
    program
      .command('init')
      .description('set this repository up to sync a project’s folders')
      .option('--content-dir <dir>', 'where the content lives (default: content)')
      .option('--scope <prefix...>', 'a folder this repository manages, like docs/')
      .option('--locales <a,b>', 'only these locales, comma separated')
      .action(async (options: { contentDir?: string; scope?: string[]; locales?: string }) => {
        await init(ctx, options)
      })

    program
      .command('diff')
      .description('what has moved, locally and on the server')
      .action(async () => {
        await runDiff(ctx)
      })

    program
      .command('status')
      .description('the one-line form of diff')
      .action(async () => {
        await status(ctx)
      })

    program
      .command('push')
      .description('send local changes to the server')
      .option('--dry-run', 'print the plan and stop')
      .option('--force', 'take the local copy, naming no base')
      .option('--allow-delete', 'delete documents the working copy no longer holds')
      .option('--publish', 'publish what the push created or updated')
      .action(
        async (options: {
          dryRun?: boolean
          force?: boolean
          allowDelete?: boolean
          publish?: boolean
        }) => {
          await push(ctx, options)
        },
      )

    program
      .command('pull')
      .description('bring the working copy up to the server')
      .option('--force', 'overwrite local changes and remove what the server dropped')
      .action(async (options: { force?: boolean }) => {
        await pull(ctx, options)
      })
  },
}
