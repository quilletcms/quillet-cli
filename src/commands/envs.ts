import { must } from '../api/client.js'
import type { CommandGroup } from '../main.js'

/** A project's environments: the parallel copies of its content (spec §6). */
export const envs: CommandGroup = {
  register(program, ctx) {
    const group = program.command('envs').description("a project's environments")

    group
      .command('list')
      .description('every environment in the project')
      .action(async () => {
        const rows = must(
          await ctx.api().GET('/api/v1/projects/{project}/environments', {
            params: { path: { project: ctx.project() } },
          }),
        )
        ctx.out.list(rows, [
          { header: 'KEY', value: (e) => e.key },
          { header: 'NAME', value: (e) => e.name },
          { header: 'DEFAULT', value: (e) => (e.isDefault ? 'yes' : '') },
          { header: 'CREATED', value: (e) => e.createdAt },
        ])
      })

    group
      .command('show')
      .description('one environment, with what it holds')
      .argument('<env>', 'the environment key')
      .action(async (env: string) => {
        const view = must(
          await ctx.api().GET('/api/v1/projects/{project}/environments/{env}', {
            params: { path: { project: ctx.project(), env } },
          }),
        )
        ctx.out.show(view)
      })

    group
      .command('create')
      .description('create an environment (personal token only)')
      .argument('<key>', 'the environment key')
      .option('--name <name>', 'what it is called; the key by default')
      .action(async (key: string, opts: { name?: string }) => {
        const view = must(
          await ctx.api().POST('/api/v1/projects/{project}/environments', {
            params: { path: { project: ctx.project() } },
            body: { key, name: opts.name ?? key },
          }),
        )
        ctx.out.done(`Created environment ${key}.`, view)
      })

    group
      .command('delete')
      .description('delete an environment and everything in it (personal token only)')
      .argument('<env>', 'the environment key')
      .action(async (env: string) => {
        await ctx.confirm(`Delete environment ${env} and everything in it?`)
        const answer = must(
          await ctx.api().DELETE('/api/v1/projects/{project}/environments/{env}', {
            params: { path: { project: ctx.project(), env } },
          }),
        )
        const { documents, versions, keys } = answer.deleted
        ctx.out.done(
          `Deleted environment ${env}: ${documents} documents, ${versions} versions, ${keys} keys.`,
          answer,
        )
      })
  },
}
