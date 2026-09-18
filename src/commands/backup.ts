import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { openReader, openWriter } from '../backup/archive.js'
import { exportProject } from '../backup/export.js'
import { LOSSY, planRestore, restore } from '../backup/restore.js'
import type { CommandGroup } from '../main.js'

/** Four requests in flight, as spec §8.2 sets it. */
const IN_FLIGHT = 4

/** `20260918-120000`: the stamp in the default archive name (spec §8.1), in UTC. */
export function stamp(now: Date): string {
  return now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

/** `backup` and the lossy `restore` of spec §8. */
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
      .description('recreate an archive’s content in this project and environment')
      .argument('<archive>', 'the directory or .tgz a backup wrote')
      .option('--publish', 'publish every document the archive had published')
      .option('--dry-run', 'print the plan and stop')
      .action(async (archive: string, options: { publish?: boolean; dryRun?: boolean }) => {
        const api = ctx.api()
        const project = ctx.project()
        // The target environment is the global --env; the archive's own is chosen from it.
        const env = ctx.env()
        const reader = await openReader(resolve(ctx.io.cwd, archive))
        try {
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
          const counts = await restore(api, ctx.io, project, env, reader, plan, {
            publish: options.publish === true,
            progress: (line) => ctx.out.progress(line),
          })
          ctx.out.done(
            `Restored into ${project}/${env}: ${counts.created} created, ${counts.updated} updated, ` +
              `${counts.unchanged} unchanged, ${plural(counts.uploaded, 'asset')} uploaded, ` +
              `${counts.reused} reused, ${counts.published} published.`,
            counts,
          )
        } finally {
          // A .tgz was unpacked into a temporary directory: it does not outlive the command.
          await reader.close()
        }
      })
  },
}
