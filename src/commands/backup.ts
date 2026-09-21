import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { must } from '../api/client.js'
import { ApiError, AuthError, CliError, DecisionError, UsageError } from '../api/errors.js'
import { openReader, openWriter, type ArchiveReader } from '../backup/archive.js'
import { exportProject } from '../backup/export.js'
import {
  abort,
  commit,
  stage,
  uploadNeeded,
  type ImportCommitView,
  type StagedArchive,
} from '../backup/import.js'
import { archiveEnvs, LOSSY, planRestore, restoreAsDrafts } from '../backup/restore.js'
import type { Context, CommandGroup } from '../main.js'

/** Four requests in flight, as spec §8.2 sets it. */
const IN_FLIGHT = 4

/** `20260918-120000`: the stamp in the default archive name (spec §8.1), in UTC. */
export function stamp(now: Date): string {
  return now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

/** What a CMS too old for a full-fidelity restore is told (spec §8.3). */
export const NO_IMPORT_ROUTE =
  'This Quillet has no import route, so an archive cannot be restored with its version ' +
  'history, asset ids and timestamps. Pass --as-drafts to recreate the newest version of ' +
  'each document instead.'

/**
 * Stages the archive, and reads a 404 as "this CMS has no import route" (spec §8.3).
 *
 * The probe this used to run cannot tell the two apart: the CMS's global filter
 * answers an unmatched route in the same envelope as everything else —
 * `{ error: 'not_found', message: 'Cannot POST /api/v1/projects/acme/import' }` —
 * so a body with an `error` code proved nothing. The stage call itself is the
 * answer, and it is one request rather than two.
 */
async function stageOrSayThereIsNoRoute(
  ctx: Context,
  reader: ArchiveReader,
  env?: string,
): Promise<StagedArchive> {
  try {
    return await stage(ctx.api(), ctx.project(), reader, { env })
  } catch (error) {
    // `Cannot POST …` is the router's own sentence; any other 404 at this route is
    // a CMS that does not have it either, and `--as-drafts` is the way past both.
    if (error instanceof ApiError && error.status === 404) throw new CliError(NO_IMPORT_ROUTE)
    throw error
  }
}

/** One line per document the schemas now in force refuse (spec §8.3). */
function sayWarnings(ctx: Context, view: ImportCommitView): void {
  for (const warning of view.warnings) {
    const fields = Object.entries(warning.errors)
      .map(([field, message]) => `${field}: ${message}`)
      .join('; ')
    ctx.out.warn(`${warning.env} ${warning.key} (${warning.locale}) ${fields}`)
  }
}

/**
 * A `cli` key minted for one environment writes into that one and nowhere else, so a
 * restore aimed anywhere else is refused before anything is staged rather than by the
 * first write that lands. `auth/me` is the one question that answers it — the same
 * call `whoami` makes. A personal token and a project-wide key reach every
 * environment and go straight through.
 */
async function assertKeyReaches(ctx: Context, target: string): Promise<void> {
  const me = must(await ctx.api().GET('/api/v1/auth/me'))
  if (me.kind !== 'key' || me.env === null || me.env === target) return
  throw new AuthError(
    `This key is bound to ${me.env}; restoring into ${target} needs a project-wide cli key ` +
      'or a personal token.',
  )
}

/**
 * Every archive environment has to exist in the target project before anything is
 * staged, so a restore of four environments into a project missing one of them is a
 * usage error rather than a refusal half way through (spec §8.3).
 */
async function assertEnvironments(ctx: Context, reader: ArchiveReader): Promise<void> {
  const wanted = await archiveEnvs(reader)
  if (wanted.length === 0) throw new CliError('The archive holds no environment to restore.')
  const held = must(
    await ctx.api().GET('/api/v1/projects/{project}/environments', {
      params: { path: { project: ctx.project() } },
    }),
  ).map((environment) => environment.key)
  const missing = wanted.filter((key) => !held.includes(key))
  if (missing.length > 0) {
    throw new UsageError(
      `${ctx.project()} has no environment ${missing.join(', ')} — it has ${held.join(', ')}. ` +
        'Create them, or name one target with --env.',
    )
  }
}

/** The lossy restore of spec §8.3.1, behind `--as-drafts`. */
async function asDrafts(
  ctx: Context,
  reader: ArchiveReader,
  options: { publish?: boolean; dryRun?: boolean },
): Promise<void> {
  const api = ctx.api()
  const project = ctx.project()
  // The target environment is the global --env; the archive's own is chosen from it.
  const env = ctx.env()
  await assertKeyReaches(ctx, env)
  const plan = await planRestore(api, project, env, reader)

  const uploads = plan.assets.filter((asset) => asset.action === 'upload').length
  const publishing = options.publish
    ? plan.documents.filter((document) => document.published).length
    : 0
  const outline =
    `${uploads} assets to upload, ${plan.assets.length - uploads} to reuse; ` +
    `${plan.documents.length} documents to create or update; publish ${publishing}`
  if (!ctx.flags.json) ctx.io.stdout(`${outline}\n${LOSSY}\n`)
  if (options.dryRun) {
    if (ctx.flags.json) ctx.out.json(plan)
    return
  }

  await ctx.confirm(`Restore into ${project}/${env}?`)
  const counts = await restoreAsDrafts(api, ctx.io, project, env, reader, plan, {
    publish: options.publish === true,
    progress: (line) => ctx.out.progress(line),
  })
  // A body naming a file the archive did not carry is said out loud: the restore wrote
  // that URL through as it was, and it points at the project the backup came from.
  const unresolved =
    counts.unresolved > 0
      ? ` ${plural(counts.unresolved, 'asset reference')} could not be rewritten.`
      : ''
  ctx.out.done(
    `Restored into ${project}/${env}: ${counts.created} created, ${counts.updated} updated, ` +
      `${counts.unchanged} unchanged, ${plural(counts.uploaded, 'asset')} uploaded, ` +
      `${counts.reused} reused, ${counts.published} published.${unresolved}`,
    counts,
  )
}

/**
 * The full-fidelity restore of spec §8.3: the archive is staged in one gzipped body,
 * the asset bytes it needs go up four at a time, and one commit writes every
 * environment with its version numbers, hashes, messages, authors, timestamps and
 * publish pointers as they were.
 */
async function throughImport(
  ctx: Context,
  reader: ArchiveReader,
  options: { dryRun?: boolean },
): Promise<void> {
  const api = ctx.api()
  const project = ctx.project()
  // The `--env` flag, and only the flag: spec §8.3 binds the narrowing to it, so a
  // `QUILLET_ENV` or a `.quilletrc` that names the environment the rest of the CLI
  // works in does not silently shrink a whole-project restore to one environment.
  // Without the flag every archive environment goes into the one of its own name.
  const target = ctx.flags.env
  if (target) await assertKeyReaches(ctx, target)
  else await assertEnvironments(ctx, reader)

  const { staged, environments } = await stageOrSayThereIsNoRoute(ctx, reader, target)
  const needed = staged.assets.needed.length
  const outline =
    `${plural(needed, 'asset')} to upload, ${staged.assets.reused.length} already held; ` +
    environments.map((e) => `${e.from} → ${e.into} (${plural(e.documents, 'document')})`).join(', ')
  if (!ctx.flags.json) ctx.io.stdout(`${outline}\n`)
  if (options.dryRun) {
    // Nothing was written, and the staged rows do not wait an hour to be swept.
    await abort(api, project, staged.id)
    if (ctx.flags.json) {
      ctx.out.json({
        id: staged.id,
        expiresAt: staged.expiresAt,
        assets: staged.assets,
        environments,
      })
    }
    return
  }

  try {
    await ctx.confirm(`Restore into ${project}: ${environments.map((e) => e.into).join(', ')}?`)
  } catch (refused) {
    await abort(api, project, staged.id)
    throw refused
  }

  const { sent, skipped } = await uploadNeeded(api, project, staged.id, reader, {
    progress: (line) => ctx.out.progress(line),
  })
  const { status, view } = await commit(api, project, staged.id)
  sayWarnings(ctx, view)
  const { documents, versions, assets, published } = view.counts
  ctx.out.done(
    `Restored into ${project}/${view.committed.join(', ')}: ${plural(documents, 'document')}, ` +
      `${plural(versions, 'version')}, ${plural(assets, 'asset')} written, ` +
      `${plural(sent, 'file')} uploaded, ${published} published.`,
    { ...view, uploaded: sent, alreadyReceived: skipped, reused: staged.assets.reused },
  )
  if (status === 207) {
    throw new DecisionError(
      `Some environments were not written: ${(view.failed ?? [])
        .map((failure) => `${failure.env} (${failure.error})`)
        .join('; ')}`,
    )
  }
}

/** `backup` and `restore` of spec §8. */
export const backup: CommandGroup = {
  register(program, ctx) {
    program
      .command('backup')
      .description('write every environment, document, version and file to an archive')
      .option('--out <path>', 'where to write it')
      .option('--dir', 'write a directory instead of a .tgz')
      // Not `--env`: the root's own `--env` would win over a command's flag of that name.
      .option('--envs <keys>', 'the environments to walk, comma separated; every one by default')
      .option('--no-assets', 'archive the file index but not the bytes')
      .action(async (options: { out?: string; dir?: boolean; envs?: string; assets: boolean }) => {
        const project = ctx.project()
        const kind = options.dir ? 'dir' : 'tgz'
        const named = `quillet-${project}-${stamp(ctx.io.now())}${options.dir ? '' : '.tgz'}`
        const out = resolve(ctx.io.cwd, options.out ?? named)
        if (existsSync(out)) await ctx.confirm(`${out} is already there. Overwrite it?`)

        const manifest = await exportProject(
          ctx.api(),
          ctx.io,
          ctx.apiUrl(),
          project,
          openWriter(out, kind),
          {
            envs: options.envs?.split(',').map((key) => key.trim()),
            assets: options.assets,
            concurrency: IN_FLIGHT,
            progress: (line) => ctx.out.progress(line),
          },
        )

        if (manifest.skipped.length) {
          ctx.out.warn(
            `Skipped: ${manifest.skipped.map((s) => `${s.what} (${s.reason})`).join(', ')}.`,
          )
        }
        const { environments, documents, versions, assets, bytes } = manifest.counts
        ctx.out.done(
          `Backed up ${project} to ${out}: ${plural(environments, 'environment')}, ` +
            `${plural(documents, 'document')}, ${plural(versions, 'version')}, ` +
            `${plural(assets, 'asset')} (${plural(bytes, 'byte')}).`,
          { ...manifest, path: out },
        )
      })

    program
      .command('restore')
      .description('put an archive back into this project')
      .argument('<archive>', 'the directory or .tgz a backup wrote')
      .option('--as-drafts', 'recreate the newest version of each document, losing the history')
      .option('--publish', 'publish every document the archive had published; --as-drafts only')
      .option('--dry-run', 'print the plan and stop')
      .action(
        async (
          archive: string,
          options: { asDrafts?: boolean; publish?: boolean; dryRun?: boolean },
        ) => {
          // Publish pointers come back as they were, so asking for them is only
          // meaningful on the path that cannot restore them.
          if (options.publish && !options.asDrafts) {
            throw new UsageError(
              '--publish is only for --as-drafts; a restore puts back what was live.',
            )
          }
          const reader = await openReader(resolve(ctx.io.cwd, archive))
          try {
            if (options.asDrafts) await asDrafts(ctx, reader, options)
            else await throughImport(ctx, reader, options)
          } finally {
            // A .tgz was unpacked into a temporary directory: it does not outlive the command.
            await reader.close()
          }
        },
      )
  },
}
