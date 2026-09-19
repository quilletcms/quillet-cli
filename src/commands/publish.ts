import { keyPath, must } from '../api/client.js'
import { CliError } from '../api/errors.js'
import type { components } from '../api/schema.js'
import type { CommandGroup, Context } from '../main.js'
import { requireKey } from './content.js'

type PublishImpactView = components['schemas']['PublishImpactView']
type PublishResult = components['schemas']['PublishResult']

const IMPACT = '/api/v1/projects/{project}/envs/{env}/publish-impact/{key}' as const
const PUBLISH = '/api/v1/projects/{project}/envs/{env}/publish' as const
const UNPUBLISH = '/api/v1/projects/{project}/envs/{env}/unpublish' as const

const where = (ctx: Context) => ({ project: ctx.project(), env: ctx.env() })

/** What became of one document, in a sentence. */
function resultLine(result: PublishResult): string {
  const at = `${result.key} (${result.locale})`
  if (result.status === 'published') return `Published ${at} v${result.version}.`
  if (result.status === 'unpublished') return `Unpublished ${at}.`
  return `Unchanged ${at}.`
}

/**
 * What else changes when this key goes live: the documents whose published bodies
 * inline it, which the delivery cache forgets along with the key itself.
 */
const impactLines = (impacts: PublishImpactView[]): string[] =>
  impacts.flatMap((impact) =>
    impact.affects.map((affected) => `${affected.key} (${affected.locale}): inlines ${impact.key}`),
  )

export const publish: CommandGroup = {
  register(program, ctx) {
    program
      .command('publish')
      .description('make the current draft of each document the live one')
      .argument('<keys...>', 'the document keys')
      .option('--impact', 'print what publishing would change, and publish nothing')
      .action(async (keys: string[], options: { impact?: boolean }) => {
        keys.forEach(requireKey)
        const api = ctx.api()
        const locale = ctx.locale()
        const impacts: PublishImpactView[] = []
        for (const key of keys) {
          impacts.push(
            must(
              await api.GET(IMPACT, {
                params: { path: { ...where(ctx), key }, query: locale ? { locale } : {} },
                pathSerializer: keyPath,
              }),
            ),
          )
        }

        // A blocker names a document the publish would refuse — unless it is in this
        // very batch. The CMS publishes a batch as one release, so a page and the
        // component it inlines go live together; the per-key preflight cannot know
        // that, and this is where the batch is known.
        //
        // A blocker that names no document is about this one's own body or schema,
        // and a batch of more than one may carry what satisfies it — the schema
        // itself, or a changed schema the body is valid under — which no target
        // could express. The publish is the authority on that; here it is a warning.
        const batch = new Set(keys)
        const refused: string[] = []
        const advisory: string[] = []
        for (const impact of impacts) {
          for (const blocker of impact.blockers) {
            if (blocker.target !== null && batch.has(blocker.target)) continue
            if (blocker.target === null && keys.length > 1) {
              // Not "cannot publish": it may well publish, and the sentence must not
              // read as a failure on a run that then succeeds.
              advisory.push(`${impact.key}: ${blocker.message} The batch may supply it.`)
            } else {
              refused.push(`Cannot publish ${blocker.target ?? impact.key}: ${blocker.message}`)
            }
          }
        }
        if (refused.length) throw new CliError(refused.join('\n'))
        for (const line of advisory) ctx.out.warn(line)

        const lines = impactLines(impacts)
        const truncated = impacts.some((impact) => impact.affectsTruncated)
        const showImpact = () => {
          for (const line of lines) ctx.out.raw(line + '\n')
          if (truncated) ctx.out.warn('More documents are affected than the API lists.')
        }
        if (options.impact) {
          if (ctx.flags.json) return ctx.out.json({ impact: impacts })
          return showImpact()
        }
        if (!ctx.flags.json) showImpact()
        // Publishing is not destructive, so a run without a terminal goes ahead.
        if (ctx.io.isTTY) await ctx.confirm(`Publish ${keys.length} documents?`)

        const { results } = must(
          await api.POST(PUBLISH, {
            params: { path: where(ctx) },
            body: { documents: keys.map((key) => ({ key, ...(locale ? { locale } : {}) })) },
          }),
        )
        if (ctx.flags.json) return ctx.out.json({ impact: impacts, results })
        if (ctx.flags.quiet) return
        for (const result of results) ctx.out.raw(resultLine(result) + '\n')
      })

    program
      .command('unpublish')
      .description('take each document out of the live environment')
      .argument('<keys...>', 'the document keys')
      .action(async (keys: string[]) => {
        keys.forEach(requireKey)
        const locale = ctx.locale()
        await ctx.confirm(`Unpublish ${keys.length} documents?`)
        const { results } = must(
          await ctx.api().POST(UNPUBLISH, {
            params: { path: where(ctx) },
            body: { documents: keys.map((key) => ({ key, ...(locale ? { locale } : {}) })) },
          }),
        )
        if (ctx.flags.json) return ctx.out.json(results)
        if (ctx.flags.quiet) return
        for (const result of results) ctx.out.raw(resultLine(result) + '\n')
      })
  },
}
