import { must } from '../api/client.js'
import { CliError } from '../api/errors.js'
import type { components } from '../api/schema.js'
import type { CommandGroup, Context } from '../main.js'

type SchemaSummary = components['schemas']['SchemaSummary']
type ValidateResult = components['schemas']['ValidateResult']

const SCHEMAS = '/api/v1/projects/{project}/envs/{env}/schemas' as const
const VALIDATE = '/api/v1/projects/{project}/envs/{env}/schemas/{name}/validate' as const

const where = (ctx: Context) => ({ project: ctx.project(), env: ctx.env() })

/** The first thing wrong with a document, which is the one worth a column. */
const firstError = (result: ValidateResult) =>
  Object.values(result.fields)[0] ?? 'This document does not match the schema.'

export const schemas: CommandGroup = {
  register(program, ctx) {
    const group = program.command('schemas').description('components and what they measure')

    group
      .command('list')
      .description('list the components of this environment')
      .action(async () => {
        const { items } = must(await ctx.api().GET(SCHEMAS, { params: { path: where(ctx) } }))
        ctx.out.list(items, [
          { header: 'NAME', value: (row: SchemaSummary) => row.name },
          { header: 'TITLE', value: (row: SchemaSummary) => row.title },
          { header: 'DRAFT', value: (row: SchemaSummary) => row.version },
          { header: 'PUBLISHED', value: (row: SchemaSummary) => row.publishedVersion },
          { header: 'DOCS', value: (row: SchemaSummary) => row.documents },
          { header: 'FIELDS', value: (row: SchemaSummary) => row.fields },
          {
            header: 'KIND',
            value: (row: SchemaSummary) => (row.singleton ? 'singleton' : row.page ? 'page' : ''),
          },
        ])
      })

    group
      .command('validate')
      .description('check every document a component is in force for')
      .argument('<name>', 'the component')
      .option('--published', 'measure the published versions rather than the drafts')
      .action(async (name: string, options: { published?: boolean }) => {
        const response = must(
          await ctx.api().POST(VALIDATE, {
            params: {
              path: { ...where(ctx), name },
              query: { mode: options.published ? 'published' : 'current' },
            },
          }),
        )
        const failed = response.results.filter((result) => !result.valid)
        const summary = `${failed.length} of ${response.results.length} documents fail.`
        if (ctx.flags.json) ctx.out.json(response)
        else {
          for (const result of failed) {
            ctx.out.raw(`${result.key} (${result.locale}): ${firstError(result)}\n`)
          }
          if (!ctx.flags.quiet && failed.length === 0) ctx.out.raw(summary + '\n')
        }
        // The count is the answer, so it is also the refusal: §6 asks for exit 1.
        if (failed.length) throw new CliError(summary)
      })
  },
}
