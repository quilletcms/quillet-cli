import { readFileSync } from 'node:fs'
import { keyPath, must } from '../api/client.js'
import { CliError, UsageError } from '../api/errors.js'
import type { components } from '../api/schema.js'
import type { CommandGroup, Context } from '../main.js'
import { readDocument, requireKey } from './content.js'

type SchemaSummary = components['schemas']['SchemaSummary']
type ValidateResult = components['schemas']['ValidateResult']

const SCHEMAS = '/api/v1/projects/{project}/envs/{env}/schemas' as const
const VALIDATE = '/api/v1/projects/{project}/envs/{env}/schemas/{name}/validate' as const
const DOCUMENT = '/api/v1/projects/{project}/envs/{env}/documents/{key}' as const

const where = (ctx: Context) => ({ project: ctx.project(), env: ctx.env() })

/**
 * A component is a document under the reserved `_schemas/` root, so it is read and
 * written through the document routes. It has one row, in the project's default
 * locale, which is why none of these three commands sends a locale.
 */
const componentKey = (name: string) => requireKey(`_schemas/${name}`)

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
            ctx.out.text(`${result.key} (${result.locale}): ${firstError(result)}\n`)
          }
          if (!ctx.flags.quiet && failed.length === 0) ctx.out.text(summary + '\n')
        }
        // The count is the answer, so it is also the refusal: §6 asks for exit 1.
        if (failed.length) throw new CliError(summary)
      })

    group
      .command('get')
      .description("print a component's definition")
      .argument('<name>', 'the component')
      .action(async (name: string) => {
        const view = await readDocument(ctx, componentKey(name))
        if (ctx.flags.json) return ctx.out.json(view.content ?? null)
        ctx.out.raw(JSON.stringify(view.content, null, 2) + '\n')
      })

    group
      .command('put')
      .description('write a component from a file')
      .argument('<name>', 'the component')
      .requiredOption('--file <path>', 'the JSON file holding the definition')
      .option('--message <message>', 'what this save changed')
      .action(async (name: string, options: { file: string; message?: string }) => {
        const key = componentKey(name)
        let content: unknown
        try {
          content = JSON.parse(readFileSync(options.file, 'utf8'))
        } catch (cause) {
          throw new UsageError(`${options.file} is not valid JSON: ${(cause as Error).message}`)
        }
        const view = must(
          await ctx.api().PUT(DOCUMENT, {
            params: { path: { ...where(ctx), key } },
            pathSerializer: keyPath,
            body: {
              type: 'json',
              content,
              ...(options.message === undefined ? {} : { message: options.message }),
            },
          }),
        )
        ctx.out.done(`Saved component ${name} v${view.version}.`, view)
      })

    group
      .command('delete')
      .description('delete a component')
      .argument('<name>', 'the component')
      .action(async (name: string) => {
        const key = componentKey(name)
        await ctx.confirm(`Delete component ${name}?`)
        must(
          await ctx.api().DELETE(DOCUMENT, {
            params: { path: { ...where(ctx), key } },
            pathSerializer: keyPath,
          }),
        )
        ctx.out.done(`Deleted component ${name}.`, { name })
      })
  },
}
