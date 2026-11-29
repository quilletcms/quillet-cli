import { readFileSync } from 'node:fs'
import { extname } from 'node:path'
import { keyPath, must } from '../api/client.js'
import { ApiError, UsageError } from '../api/errors.js'
import type { components } from '../api/schema.js'
import type { CommandGroup, Context } from '../main.js'
import { validKey } from '../sync/layout.js'
import { publishDocuments } from './publish.js'

type DocumentView = components['schemas']['DocumentView']
type VersionView = components['schemas']['VersionView']
type ReferenceUse = components['schemas']['ReferenceUse']
type TranslationStatus = components['schemas']['TranslationStatus']
type WorkQueueItem = components['schemas']['WorkQueueItem']
type DocumentType = DocumentView['type']
type WorkQueueView = components['schemas']['WorkQueuePage']['view']

/**
 * A document key, checked against the one copy of the CMS's grammar this tool has
 * (`sync/layout.ts`), so a key the CMS accepts is a key the CLI sends.
 *
 * `_index` on its own is the root folder's settings document — `parseKey` accepts
 * it and `indexFolderOf` answers the root for it — so it is a key like any other.
 * `_schemas`, `_singletons` and `_lakes` are folders and name no document alone.
 */
export function requireKey(key: string): string {
  if (!validKey(key.split('/'))) {
    throw new UsageError(
      `"${key}" is not a document key. A key is lowercase segments joined by / — docs/intro, docs/v1.2/intro, _index, docs/_index, _schemas/hero, _singletons/settings or _lakes/checkout-errors.`,
    )
  }
  return key
}

/** An instant as a column: to the second, in UTC. */
const instant = (value: string | null | undefined) =>
  value ? new Date(value).toISOString().replace(/\.\d{3}Z$/, 'Z') : ''

/** The type a file's extension names (§6): `.json`, `.md`, anything else text. */
export function typeOfFile(path: string): DocumentType {
  const extension = extname(path).toLowerCase()
  if (extension === '.json') return 'json'
  if (extension === '.md' || extension === '.markdown') return 'md'
  return 'text'
}

/** The body of a document, read from a file and parsed for a `json` document. */
function bodyOfFile(path: string, type: DocumentType): unknown {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (cause) {
    throw new UsageError(`Could not read ${path}: ${(cause as Error).message}`)
  }
  if (type !== 'json') return text
  try {
    return JSON.parse(text)
  } catch (cause) {
    throw new UsageError(`${path} is not valid JSON: ${(cause as Error).message}`)
  }
}

/** Follows `nextCursor` to the end, or until `limit` rows have been collected. */
export async function pageThrough<T>(
  load: (cursor?: string) => Promise<{ items: T[]; nextCursor: string | null }>,
  limit?: number,
): Promise<T[]> {
  const rows: T[] = []
  let cursor: string | undefined
  do {
    const page = await load(cursor)
    rows.push(...page.items)
    cursor = page.nextCursor ?? undefined
  } while (cursor && (limit === undefined || rows.length < limit))
  return limit === undefined ? rows : rows.slice(0, limit)
}

/**
 * The same refusal, with the places that hold the thing back listed under it. The
 * lines belong to the message because `run` prints the message and exits: an
 * `--json` caller gets the API's envelope untouched, which is why callers skip this.
 */
export function withReferrers(err: ApiError, lines: string[]): ApiError {
  return new ApiError([err.message, ...lines].join('\n'), {
    status: err.status,
    code: err.code,
    fields: err.fields,
    details: err.details,
    exitCode: err.exitCode,
  })
}

/** `  landing/home (en-US) at hero`, the line a referrer is printed as. */
export const referrerLine = (use: { key: string; locale: string; path: string }) =>
  `  ${use.key} (${use.locale}) at ${use.path}`

const DOCUMENTS = '/api/v1/projects/{project}/envs/{env}/documents' as const
const DOCUMENT = '/api/v1/projects/{project}/envs/{env}/documents/{key}' as const
const VERSIONS = '/api/v1/projects/{project}/envs/{env}/versions/{key}' as const
const REFERENCES = '/api/v1/projects/{project}/envs/{env}/references/{key}' as const
const TRANSLATIONS = '/api/v1/projects/{project}/envs/{env}/translations/{key}' as const
const REVIEW = '/api/v1/projects/{project}/envs/{env}/translations/{key}/review' as const
const WORK_QUEUE = '/api/v1/projects/{project}/envs/{env}/work-queue' as const

/** `{ project, env }`, the path every route in this group starts from. */
const where = (ctx: Context) => ({ project: ctx.project(), env: ctx.env() })

/** One document, by key and by the locale the run resolved. */
export async function readDocument(ctx: Context, key: string, locale?: string) {
  return must(
    await ctx.api().GET(DOCUMENT, {
      params: { path: { ...where(ctx), key }, query: locale ? { locale } : {} },
      pathSerializer: keyPath,
    }),
  )
}

/** The body as it is printed: a JSON document pretty, anything else as it was written. */
const bodyText = (view: DocumentView) =>
  view.type === 'json' ? JSON.stringify(view.content, null, 2) + '\n' : String(view.content ?? '')

/** The view without the body, for `--meta`. */
function metaOf(view: DocumentView): Record<string, unknown> {
  const meta: Record<string, unknown> = { ...view }
  delete meta.content
  return meta
}

const listColumns = [
  { header: 'KEY', value: (row: DocumentView) => row.key },
  { header: 'LOCALE', value: (row: DocumentView) => row.locale },
  { header: 'TYPE', value: (row: DocumentView) => row.type },
  { header: 'V', value: (row: DocumentView) => row.version },
  { header: 'PUBLISHED', value: (row: DocumentView) => row.publishedVersion },
  { header: 'TITLE', value: (row: DocumentView) => row.title },
]

const referenceColumns = [
  { header: 'KEY', value: (row: ReferenceUse) => row.key },
  { header: 'LOCALE', value: (row: ReferenceUse) => row.locale },
  { header: 'PATH', value: (row: ReferenceUse) => row.path },
]

/** What a review says, in one cell: why it is wanted, or that nobody needs to look. */
const reviewCell = (status: { review: TranslationStatus['review'] }) =>
  status.review === null ? '' : status.review.needed ? (status.review.reason ?? 'needed') : 'ok'

export const content: CommandGroup = {
  register(program, ctx) {
    const group = program.command('content').description('read and write documents')

    group
      .command('list')
      .description('list documents')
      .argument('[prefix]', 'only keys under this folder')
      .option('--type <type>', 'only json, md or text documents')
      .option('--all-locales', 'repeat the listing for every locale of the project')
      // The listing leaves folder settings out, the way the dashboard's tree does;
      // this is how a script asks for them without knowing the folders by name.
      .option('--include-index', "include each folder's _index document")
      .action(
        async (
          prefix: string | undefined,
          options: { type?: string; allLocales?: boolean; includeIndex?: boolean },
        ) => {
          const api = ctx.api()
          const type = options.type as DocumentType | undefined
          const locales = options.allLocales
            ? must(
                await api.GET('/api/v1/projects/{project}', {
                  params: { path: { project: ctx.project() } },
                }),
              ).locales
            : [ctx.locale()]
          const rows: DocumentView[] = []
          for (const locale of locales) {
            rows.push(
              ...(await pageThrough(async (cursor) =>
                must(
                  await api.GET(DOCUMENTS, {
                    params: {
                      path: where(ctx),
                      query: {
                        ...(prefix ? { prefix } : {}),
                        ...(type ? { type } : {}),
                        ...(locale ? { locale } : {}),
                        ...(options.includeIndex ? { includeIndex: 'true' as const } : {}),
                        ...(cursor ? { cursor } : {}),
                      },
                    },
                  }),
                ),
              )),
            )
          }
          ctx.out.list(rows, listColumns)
        },
      )

    group
      .command('get')
      .description("print a document's body")
      .argument('<key>', 'the document key')
      .option('--meta', 'print the view rather than the body')
      .action(async (key: string, options: { meta?: boolean }) => {
        const view = await readDocument(ctx, requireKey(key), ctx.locale())
        if (options.meta) return ctx.out.show(metaOf(view))
        // The body is what this command is for, so it is also what `--json` answers;
        // `--meta` is how the view is asked for (§6).
        if (ctx.flags.json) return ctx.out.json(view.content ?? null)
        ctx.out.raw(bodyText(view))
      })

    group
      .command('put')
      .description('write a document from a file')
      .argument('<key>', 'the document key')
      .requiredOption('--file <path>', 'the file to send as the body')
      .option('--type <type>', 'json, md or text; inferred from the extension by default')
      .option('--title <title>', 'the title to store')
      .option('--tags <tags>', 'a comma-separated list of tags')
      .option('--schema <name>', 'the component to bind the document to')
      .option('--message <message>', 'what this save changed')
      .option('--if-match <hash>', 'save only while the document still has this content hash')
      .action(
        async (
          key: string,
          options: {
            file: string
            type?: string
            title?: string
            tags?: string
            schema?: string
            message?: string
            ifMatch?: string
          },
        ) => {
          requireKey(key)
          const type = (options.type as DocumentType | undefined) ?? typeOfFile(options.file)
          const locale = ctx.locale()
          const view = must(
            await ctx.api().PUT(DOCUMENT, {
              params: {
                path: { ...where(ctx), key },
                query: locale ? { locale } : {},
                ...(options.ifMatch ? { header: { 'If-Match': `W/"${options.ifMatch}"` } } : {}),
              },
              pathSerializer: keyPath,
              body: {
                type,
                content: bodyOfFile(options.file, type),
                ...(options.title === undefined ? {} : { title: options.title }),
                ...(options.tags === undefined
                  ? {}
                  : {
                      tags: options.tags
                        .split(',')
                        .map((tag) => tag.trim())
                        .filter(Boolean),
                    }),
                ...(options.schema === undefined ? {} : { schema: options.schema }),
                ...(options.message === undefined ? {} : { message: options.message }),
              },
            }),
          )
          ctx.out.done(`Saved ${key} (${locale ?? view.locale}) v${view.version}.`, view)
        },
      )

    group
      .command('delete')
      .description('delete a document')
      .argument('<key>', 'the document key')
      .action(async (key: string) => {
        requireKey(key)
        const locale = ctx.locale()
        const shown = locale ? `${key} (${locale})` : key
        await ctx.confirm(`Delete ${shown}?`)
        try {
          must(
            await ctx.api().DELETE(DOCUMENT, {
              params: { path: { ...where(ctx), key }, query: locale ? { locale } : {} },
              pathSerializer: keyPath,
            }),
          )
        } catch (err) {
          if (!(err instanceof ApiError) || err.code !== 'in_use' || ctx.flags.json) throw err
          const { usedBy } = must(
            await ctx.api().GET(REFERENCES, {
              params: { path: { ...where(ctx), key }, query: locale ? { locale } : {} },
              pathSerializer: keyPath,
            }),
          )
          throw usedBy.length === 0 ? err : withReferrers(err, usedBy.map(referrerLine))
        }
        ctx.out.done(`Deleted ${shown}.`, { key, locale: locale ?? null })
      })

    group
      .command('versions')
      .description("list a document's history, newest first")
      .argument('<key>', 'the document key')
      .option('--limit <n>', 'stop after this many versions')
      .action(async (key: string, options: { limit?: string }) => {
        requireKey(key)
        const rows = await versionsOf(ctx, key, false, Number(options.limit) || undefined)
        ctx.out.list(rows, [
          { header: 'V', value: (row: VersionView) => row.number },
          { header: 'CREATED', value: (row: VersionView) => instant(row.createdAt) },
          { header: 'BY', value: (row: VersionView) => row.createdBy },
          { header: 'PUBLISHED', value: (row: VersionView) => (row.publishedAt ? 'yes' : '') },
          { header: 'MESSAGE', value: (row: VersionView) => row.message },
        ])
      })

    group
      .command('restore')
      .description("write an earlier version's body back as a draft")
      .argument('<key>', 'the document key')
      // `--version` cannot be a flag here: the program's own `--version` is parsed
      // before a subcommand is dispatched, so it would print the CLI's version and exit.
      .argument('<version>', 'the version to restore')
      .option('--publish', 'publish the restored body too, rather than leaving a draft')
      .action(async (key: string, version: string, options: { publish?: boolean }) => {
        requireKey(key)
        const number = Number(version)
        if (!Number.isInteger(number) || number < 1) {
          throw new UsageError(`restore takes a version number, not "${version}".`)
        }
        const locale = ctx.locale()
        const versions = await versionsOf(ctx, key, true)
        const chosen = versions.find((version) => version.number === number)
        if (!chosen) throw new UsageError(`${key} has no version ${number}.`)
        const view = await readDocument(ctx, key, locale)
        const written = must(
          await ctx.api().PUT(DOCUMENT, {
            params: { path: { ...where(ctx), key }, query: locale ? { locale } : {} },
            pathSerializer: keyPath,
            body: { type: view.type, content: chosen.content, message: `Restored v${number}` },
          }),
        )
        const at = `${key} (${locale ?? written.locale})`
        // The draft is the restore; making it live is a second decision, which is why
        // the summary names the command that takes it when `--publish` did not.
        if (!options.publish) {
          return ctx.out.done(
            `Restored ${at} v${number} as draft v${written.version}. ` +
              `Run \`quillet publish ${key}\` to make it live.`,
            { ...written, published: false },
          )
        }
        await publishDocuments(ctx, [{ key, ...(locale ? { locale } : {}) }])
        ctx.out.done(`Restored ${at} v${number} as v${written.version} and published it.`, {
          ...written,
          published: true,
        })
      })

    group
      .command('refs')
      .description('list what points at a document')
      .argument('<key>', 'the document key')
      .action(async (key: string) => {
        requireKey(key)
        const locale = ctx.locale()
        const { usedBy } = must(
          await ctx.api().GET(REFERENCES, {
            params: { path: { ...where(ctx), key }, query: locale ? { locale } : {} },
            pathSerializer: keyPath,
          }),
        )
        ctx.out.list(usedBy, referenceColumns)
      })

    group
      .command('translations')
      .description('how complete every locale of a key is, and what needs review')
      .argument('<key>', 'the document key')
      .action(async (key: string) => {
        requireKey(key)
        const view = must(
          await ctx.api().GET(TRANSLATIONS, {
            params: { path: { ...where(ctx), key } },
            pathSerializer: keyPath,
          }),
        )
        ctx.out.list(
          view.locales,
          [
            { header: 'LOCALE', value: (row: TranslationStatus) => row.locale },
            { header: 'STATUS', value: (row: TranslationStatus) => row.state },
            // `fallbacks` is what the row still inherits: the schema carries no list
            // of the fields themselves.
            { header: 'MISSING', value: (row: TranslationStatus) => row.fallbacks.join(', ') },
            { header: 'REVIEW', value: reviewCell },
          ],
          view,
        )
      })

    group
      .command('review')
      .description('mark a translation as reviewed against the source it was made from')
      .argument('<key>', 'the document key')
      .action(async (key: string) => {
        requireKey(key)
        const locale = ctx.locale()
        if (!locale) throw new UsageError('content review needs the locale to mark: --locale <l>.')
        const view = must(
          await ctx.api().GET(TRANSLATIONS, {
            params: { path: { ...where(ctx), key } },
            pathSerializer: keyPath,
          }),
        )
        const row = view.locales.find((entry) => entry.locale === locale)
        const source = view.locales.find((entry) => entry.locale === view.defaultLocale)
        if (!row || row.version === null) throw new UsageError(`${key} has no ${locale} row yet.`)
        if (!source || source.version === null) {
          throw new UsageError(`${key} has no ${view.defaultLocale} source to review against.`)
        }
        const sourceVersion = source.version
        must(
          await ctx.api().POST(REVIEW, {
            params: { path: { ...where(ctx), key }, query: { locale } },
            pathSerializer: keyPath,
            body: { sourceVersion, version: row.version },
          }),
        )
        ctx.out.done(`Marked ${key} (${locale}) as reviewed against source v${sourceVersion}.`, {
          key,
          locale,
          sourceVersion,
          version: row.version,
        })
      })

    group
      .command('work-queue')
      .description('the documents with something outstanding')
      .option('--view <view>', 'unpublished, missing, partial or needs-review', 'unpublished')
      .option('--prefix <prefix>', 'only keys under this folder')
      .option('--schema <name>', 'only documents bound to this component')
      .option('--limit <n>', 'stop after this many rows')
      .action(
        async (options: { view: string; prefix?: string; schema?: string; limit?: string }) => {
          const api = ctx.api()
          const locale = ctx.locale()
          const limit = Number(options.limit) || undefined
          const rows = await pageThrough<WorkQueueItem>(
            async (cursor) =>
              must(
                await api.GET(WORK_QUEUE, {
                  params: {
                    path: where(ctx),
                    query: {
                      view: options.view as WorkQueueView,
                      ...(options.prefix ? { prefix: options.prefix } : {}),
                      ...(options.schema ? { schema: options.schema } : {}),
                      ...(locale ? { locale } : {}),
                      ...(limit ? { limit: String(limit) } : {}),
                      ...(cursor ? { cursor } : {}),
                    },
                  },
                }),
              ),
            limit,
          )
          ctx.out.list(rows, [
            { header: 'KEY', value: (row: WorkQueueItem) => row.key },
            { header: 'LOCALE', value: (row: WorkQueueItem) => row.locale },
            { header: 'TYPE', value: (row: WorkQueueItem) => row.type },
            { header: 'SCHEMA', value: (row: WorkQueueItem) => row.effectiveSchema },
            { header: 'V', value: (row: WorkQueueItem) => row.version },
            { header: 'PUBLISHED', value: (row: WorkQueueItem) => row.publishedVersion },
            { header: 'UPDATED', value: (row: WorkQueueItem) => instant(row.updatedAt) },
          ])
        },
      )
  },
}

/** A key's history, optionally with each version's body (what `restore` needs). */
async function versionsOf(
  ctx: Context,
  key: string,
  bodies: boolean,
  limit?: number,
): Promise<VersionView[]> {
  const api = ctx.api()
  const locale = ctx.locale()
  return pageThrough<VersionView>(
    async (cursor) =>
      must(
        await api.GET(VERSIONS, {
          params: {
            path: { ...where(ctx), key },
            query: {
              ...(locale ? { locale } : {}),
              ...(bodies ? { bodies: '1' as const } : {}),
              ...(limit ? { limit: String(limit) } : {}),
              ...(cursor ? { cursor } : {}),
            },
          },
          pathSerializer: keyPath,
        }),
      ),
    limit,
  )
}
