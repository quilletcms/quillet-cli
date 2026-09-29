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

/**
 * The publish route itself: one transaction, one instant, whatever the caller names.
 *
 * `publish` reads the impact and asks before it calls this; a command that has
 * already decided — `content restore --publish`, which has just written the draft it
 * is making live — calls it on its own, so there is one place the CLI publishes from.
 */
export async function publishDocuments(
  ctx: Context,
  documents: Array<{ key: string; locale?: string }>,
): Promise<PublishResult[]> {
  const { results } = must(
    await ctx.api().POST(PUBLISH, { params: { path: where(ctx) }, body: { documents } }),
  )
  return results
}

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

        // A blocker names what the publish of this one document would refuse. In a
        // batch that is advice, not a verdict: the CMS publishes a batch as one
        // release, and what one document's preflight refuses another may supply — the
        // component it inlines, the schema it is bound to, or a changed schema or
        // folder setting under which the old refusal no longer applies. The per-key
        // preflight measures against what is published today and cannot see any of
        // that, so for a batch it warns and the publish decides. A document published
        // alone has nothing beside it that could change the answer, so it is refused
        // here, before the POST, as it always was.
        const batch = new Set(keys)
        const advisory = keys.length > 1
        const warnings = impacts.flatMap((impact) =>
          impact.blockers
            .filter((blocker) => blocker.target === null || !batch.has(blocker.target))
            .map((blocker) =>
              advisory
                ? `${impact.key}: ${blocker.message} The batch may supply it.`
                : `Cannot publish ${blocker.target ?? impact.key}: ${blocker.message}`,
            ),
        )
        if (warnings.length && !advisory) throw new CliError(warnings.join('\n'))
        for (const line of warnings) ctx.out.warn(line)

        const lines = impactLines(impacts)
        const truncated = impacts.some((impact) => impact.affectsTruncated)
        const showImpact = () => {
          for (const line of lines) ctx.out.text(line + '\n')
          if (truncated) ctx.out.warn('More documents are affected than the API lists.')
        }
        if (options.impact) {
          if (ctx.flags.json) return ctx.out.json({ impact: impacts })
          return showImpact()
        }
        if (!ctx.flags.json) showImpact()
        // Publishing is not destructive, so a run without a terminal goes ahead.
        if (ctx.io.isTTY) await ctx.confirm(`Publish ${keys.length} documents?`)

        const results = await publishDocuments(
          ctx,
          keys.map((key) => ({ key, ...(locale ? { locale } : {}) })),
        )
        if (ctx.flags.json) return ctx.out.json({ impact: impacts, results })
        if (ctx.flags.quiet) return
        for (const result of results) ctx.out.text(resultLine(result) + '\n')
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
        for (const result of results) ctx.out.text(resultLine(result) + '\n')
      })
  },
}
