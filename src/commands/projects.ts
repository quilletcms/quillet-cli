import { must } from '../api/client.js'
import { UsageError } from '../api/errors.js'
import type { CommandGroup } from '../main.js'

/** A comma-separated flag, written `en-US, fr-FR` or `en-US,fr-FR`. */
const listOf = (value: string, flag: string): string[] => {
  const items = value
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
  if (items.length === 0) throw new UsageError(`${flag} needs at least one value.`)
  return items
}

/** The projects the credential belongs to (spec §6). */
export const projects: CommandGroup = {
  register(program, ctx) {
    const group = program.command('projects').description('the projects you belong to')

    group
      .command('list')
      .description('every project this credential can see')
      .action(async () => {
        const rows = must(await ctx.api().GET('/api/v1/projects'))
        ctx.out.list(rows, [
          { header: 'SLUG', value: (p) => p.slug },
          { header: 'NAME', value: (p) => p.name },
          { header: 'ROLE', value: (p) => p.role },
          { header: 'LOCALES', value: (p) => p.locales.join(',') },
        ])
      })

    group
      .command('show')
      .description('one project, defaulting to the configured one')
      .argument('[slug]', 'the project slug')
      .action(async (slug: string | undefined) => {
        const project = slug ?? ctx.project()
        const view = must(
          await ctx.api().GET('/api/v1/projects/{project}', { params: { path: { project } } }),
        )
        ctx.out.show(view)
      })

    group
      .command('create')
      .description('create a project; --env names its environment (personal token only)')
      .argument('<slug>', 'the project slug')
      .requiredOption('--name <name>', 'what the project is called')
      .requiredOption('--locales <list>', 'the locales it is authored in, comma separated')
      .option('--default-locale <locale>', 'the locale bodies are bound to; the first by default')
      .action(
        async (slug: string, opts: { name: string; locales: string; defaultLocale?: string }) => {
          const locales = listOf(opts.locales, '--locales')
          const view = must(
            await ctx.api().POST('/api/v1/projects', {
              body: {
                slug,
                name: opts.name,
                locales,
                defaultLocale: opts.defaultLocale ?? locales[0],
                // `--env` is one of the global flags, so it is read where they are
                // resolved; the project gets `main` when it was not given.
                environments: [{ key: ctx.flags.env ?? 'main' }],
              },
            }),
          )
          ctx.out.done(`Created project ${slug}.`, view)
        },
      )
  },
}
