import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { must } from '../api/client.js'
import type { CommandGroup } from '../main.js'

/** The first line of a generated file, carrying the ETag the next run sends back. */
export const ETAG_HEADER_PREFIX = '// quillet-types etag: '

const TYPES = '/api/v1/projects/{project}/envs/{env}/types' as const

/** The ETag a generated file remembers, or nothing if this is the first run. */
function etagOf(out: string): string {
  if (!existsSync(out)) return ''
  const firstLine = readFileSync(out, 'utf8').split('\n', 1)[0] ?? ''
  return firstLine.startsWith(ETAG_HEADER_PREFIX)
    ? firstLine.slice(ETAG_HEADER_PREFIX.length).trim()
    : ''
}

export const types: CommandGroup = {
  register(program, ctx) {
    program
      .command('types')
      .description("generate a .d.ts for this environment's components")
      .option('--out <file>', 'where to write the declarations', 'quillet.d.ts')
      .option('--draft', 'type the drafts rather than the published versions')
      .action(async (options: { out: string; draft?: boolean }) => {
        const out = resolve(ctx.io.cwd, options.out)
        const etag = etagOf(out)
        const result = await ctx.api().GET(TYPES, {
          params: {
            path: { project: ctx.project(), env: ctx.env() },
            query: options.draft ? { draft: '1' } : {},
            ...(etag ? { header: { 'If-None-Match': etag } } : {}),
          },
          headers: { accept: 'text/plain' },
          parseAs: 'text',
        })
        // The file already holds what the API would send, so nothing is written.
        if (result.response.status === 304) {
          return ctx.out.done(`${out} is up to date`, { out, changed: false })
        }
        const body = must<string>(result)
        mkdirSync(dirname(out), { recursive: true })
        writeFileSync(
          out,
          `${ETAG_HEADER_PREFIX}${result.response.headers.get('etag') ?? ''}\n${body}`,
        )
        ctx.out.done(`wrote ${out}`, { out, changed: true })
      })
  },
}
