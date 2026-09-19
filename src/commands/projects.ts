import { must } from '../api/client.js'
import type { CommandGroup } from '../main.js'

/**
 * The projects the credential belongs to (spec §6).
 *
 * Reading only: this tool operates the content of a project it is pointed at, and a
 * project itself — like its members and its keys — is made on the dashboard.
 */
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
  },
}
