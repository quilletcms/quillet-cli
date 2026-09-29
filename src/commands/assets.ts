import { createHash, randomBytes } from 'node:crypto'
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { must } from '../api/client.js'
import { ApiError, CliError, DecisionError, UsageError, errorFromResponse } from '../api/errors.js'
import type { components } from '../api/schema.js'
import type { CommandGroup, Context } from '../main.js'
import { pageThrough, referrerLine, withReferrers } from './content.js'
import { resolveFolder } from './folders.js'

type AssetView = components['schemas']['AssetView']
type AssetUsage = components['schemas']['AssetUsage']
type Visibility = AssetView['visibility']

const ASSETS = '/api/v1/projects/{project}/assets' as const
const ASSET = '/api/v1/projects/{project}/assets/{id}' as const
const ASSET_REFERENCES = '/api/v1/projects/{project}/assets/{id}/references' as const

/** Refused before the bytes are read; the API's own cap is smaller than this. */
const MAX_UPLOAD_BYTES = 100 * 1024 * 1024

const SIZE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'] as const

/** `1.2 MB`: enough to compare two files at a glance, and no more. */
export function formatSize(bytes: number): string {
  let size = bytes
  let unit = 0
  while (size >= 1024 && unit < SIZE_UNITS.length - 1) {
    size /= 1024
    unit++
  }
  return unit === 0 ? `${size} B` : `${size.toFixed(1)} ${SIZE_UNITS[unit]}`
}

const dimensions = (asset: AssetView) =>
  asset.width === null || asset.height === null ? '' : `${asset.width}×${asset.height}`

const instant = (value: string) => new Date(value).toISOString().replace(/\.\d{3}Z$/, 'Z')

/** What the project's files add up to, against the quota it was given. */
const usageLine = (count: number, usage: AssetUsage) =>
  usage.quotaBytes === null
    ? `${count} files, ${formatSize(usage.bytes)} used`
    : `${count} files, ${formatSize(usage.bytes)} of ${formatSize(usage.quotaBytes)}`

const collect = (value: string, previous: string[]) => [...previous, value]

const where = (ctx: Context) => ({ project: ctx.project() })

/** One file's metadata, which `show`, `delete` and `download` all start from. */
const readAsset = async (ctx: Context, id: string) =>
  must(await ctx.api().GET(ASSET, { params: { path: { ...where(ctx), id } } }))

export const assets: CommandGroup = {
  register(program, ctx) {
    const group = program.command('assets').description("a project's files")

    group
      .command('list')
      .description("list a project's files")
      .option('--q <text>', 'search file names')
      .option('--mime <mime>', 'only this type or family; may be repeated', collect, [])
      .option('--folder <id>', 'only this folder, or root')
      .option('--visibility <visibility>', 'only public or only private files')
      .action(
        async (options: { q?: string; mime: string[]; folder?: string; visibility?: string }) => {
          const api = ctx.api()
          let usage: AssetUsage | undefined
          const items = await pageThrough<AssetView>(async (cursor) => {
            const page = must(
              await api.GET(ASSETS, {
                params: {
                  path: where(ctx),
                  query: {
                    ...(options.q ? { q: options.q } : {}),
                    ...(options.mime.length ? { mime: options.mime } : {}),
                    ...(options.folder ? { folder: options.folder } : {}),
                    ...(options.visibility ? { visibility: options.visibility as Visibility } : {}),
                    ...(cursor ? { cursor } : {}),
                  },
                },
              }),
            )
            usage = page.usage
            return page
          })
          ctx.out.list(items, [
            { header: 'ID', value: (row: AssetView) => row.id },
            { header: 'NAME', value: (row: AssetView) => row.name },
            { header: 'MIME', value: (row: AssetView) => row.mime },
            { header: 'SIZE', value: (row: AssetView) => formatSize(row.size), align: 'right' },
            { header: 'VISIBILITY', value: (row: AssetView) => row.visibility },
            { header: 'DIMENSIONS', value: dimensions },
            { header: 'CREATED', value: (row: AssetView) => instant(row.createdAt) },
          ])
          // The footer is about the project rather than the listing, so it keeps off
          // stdout and stays out of the way of `--json`.
          if (usage && !ctx.flags.json && !ctx.flags.quiet) {
            ctx.io.stderr(usageLine(items.length, usage) + '\n')
          }
        },
      )

    group
      .command('show')
      .description("one file's metadata, with the URL it is served from")
      .argument('<id>', 'the file id')
      .action(async (id: string) => {
        const asset = await readAsset(ctx, id)
        ctx.out.show(
          {
            id: asset.id,
            name: asset.name,
            mime: asset.mime,
            size: formatSize(asset.size),
            dimensions: dimensions(asset),
            visibility: asset.visibility,
            folderId: asset.folderId,
            alt: asset.alt,
            sha256: asset.sha256,
            url: asset.url,
            createdBy: asset.createdBy,
            createdAt: instant(asset.createdAt),
            updatedAt: instant(asset.updatedAt),
          },
          asset,
        )
      })

    group
      .command('upload')
      .description('upload one or more files')
      .argument('<files...>', 'the files to upload')
      .option('--private', 'store the files as private, behind a signed URL')
      .option('--alt <text>', 'the description to store with every file')
      .option('--folder <id|path>', 'the folder to upload into, by id or by name path')
      .action(
        async (files: string[], options: { private?: boolean; alt?: string; folder?: string }) => {
          for (const file of files) {
            if (!existsSync(file)) throw new UsageError(`${file} does not exist.`)
            const { size } = statSync(file)
            if (size > MAX_UPLOAD_BYTES) {
              throw new UsageError(
                `${file} is ${formatSize(size)}, over the ${formatSize(MAX_UPLOAD_BYTES)} this command sends.`,
              )
            }
          }
          const api = ctx.api()
          // Resolved once, before any bytes go out: a mistyped folder should refuse
          // the whole upload rather than land the first file and then stop.
          const folder =
            options.folder === undefined ? undefined : await resolveFolder(ctx, options.folder)
          const uploaded: AssetView[] = []
          for (const file of files) {
            const form = new FormData()
            form.append('file', new Blob([readFileSync(file)]), basename(file))
            if (options.alt !== undefined) form.append('alt', options.alt)
            if (options.private) form.append('visibility', 'private')
            if (folder !== undefined) form.append('folder', folder)
            const asset = must(
              await api.POST(ASSETS, {
                params: { path: where(ctx) },
                // A FormData body: openapi-fetch passes it through, and leaves the
                // content type to the runtime so the boundary is the one it wrote.
                body: form as unknown as { file: string },
                bodySerializer: (body) => body as unknown as FormData,
              }),
            )
            uploaded.push(asset)
            if (!ctx.flags.json && !ctx.flags.quiet) {
              ctx.out.text(`Uploaded ${asset.name} as ${asset.id} (${formatSize(asset.size)}).\n`)
            }
          }
          if (ctx.flags.json) ctx.out.json(uploaded)
        },
      )

    group
      .command('update')
      .description("change a file's name, description, visibility or folder")
      .argument('<id>', 'the file id')
      .option('--name <name>', 'the name to show')
      .option('--alt <text>', 'the description')
      .option('--visibility <visibility>', 'public or private')
      .option('--folder <id>', 'the folder to move it to, or root')
      .action(
        async (
          id: string,
          options: { name?: string; alt?: string; visibility?: string; folder?: string },
        ) => {
          const body = {
            ...(options.name === undefined ? {} : { name: options.name }),
            ...(options.alt === undefined ? {} : { alt: options.alt }),
            ...(options.visibility === undefined
              ? {}
              : { visibility: options.visibility as Visibility }),
            ...(options.folder === undefined
              ? {}
              : { folderId: options.folder === 'root' ? null : options.folder }),
          }
          if (Object.keys(body).length === 0) {
            throw new UsageError('Nothing to change: pass --name, --alt, --visibility or --folder.')
          }
          const asset = must(
            await ctx.api().PATCH(ASSET, { params: { path: { ...where(ctx), id } }, body }),
          )
          ctx.out.done(`Updated ${asset.name}.`, asset)
        },
      )

    group
      .command('delete')
      .description('delete a file')
      .argument('<id>', 'the file id')
      .action(async (id: string) => {
        const asset = await readAsset(ctx, id)
        await ctx.confirm(`Delete ${asset.name}?`)
        try {
          must(await ctx.api().DELETE(ASSET, { params: { path: { ...where(ctx), id } } }))
        } catch (err) {
          if (!(err instanceof ApiError) || err.code !== 'in_use' || ctx.flags.json) throw err
          const { usedBy } = must(
            await ctx.api().GET(ASSET_REFERENCES, { params: { path: { ...where(ctx), id } } }),
          )
          throw usedBy.length === 0 ? err : withReferrers(err, usedBy.map(referrerLine))
        }
        ctx.out.done(`Deleted ${asset.name}.`, { id })
      })

    group
      .command('download')
      .description('write a file to disk')
      .argument('<id>', 'the file id')
      .option('--out <path>', "where to write it; the file's own name by default")
      .action(async (id: string, options: { out?: string }) => {
        const asset = await readAsset(ctx, id)
        // The stored name is the uploader's and may hold separators: only its last
        // segment names the default file, so a download never writes outside the cwd.
        const name = basename(asset.name)
        if (!options.out && (name === '' || name === '.' || name === '..')) {
          throw new UsageError(
            `${JSON.stringify(asset.name)} is not a file name to save as. Pass --out <path>.`,
          )
        }
        const path = resolve(ctx.io.cwd, options.out ?? name)
        if (existsSync(path) && !ctx.flags.yes) {
          throw new DecisionError(`${path} is already there. Pass --yes to overwrite it.`)
        }
        // The URL the API answered: a private file's is signed and carries no credential.
        const response = await ctx.io.fetch(asset.url)
        if (!response.ok || !response.body) throw await errorFromResponse(response)
        const digest = createHash('sha256')
        mkdirSync(dirname(path), { recursive: true })
        // The bytes land beside the target and are renamed over it only once they check
        // out: a dropped connection or a wrong checksum leaves the file that was there,
        // and nothing half-written under either name.
        const partial = `${path}.${randomBytes(4).toString('hex')}.partial`
        // Opened here, not by the stream: its own open is asynchronous and could land
        // after a failed pipeline had already removed the file, recreating it.
        const sink = createWriteStream(partial, { fd: openSync(partial, 'w') })
        let sha256: string
        try {
          await pipeline(
            Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]),
            async function* (chunks: AsyncIterable<Uint8Array>) {
              for await (const chunk of chunks) {
                digest.update(chunk)
                yield chunk
              }
            },
            sink,
          )
          sha256 = digest.digest('hex')
          if (sha256 !== asset.sha256) {
            throw new CliError(
              `${asset.name} arrived with a different checksum than ${asset.id} names, so it was not kept.`,
            )
          }
          renameSync(partial, path)
        } catch (cause) {
          // Closed first, so the descriptor is let go before the name is. Not `once`,
          // which rejects on the stream's own error — the one this catch is handling.
          await new Promise<void>((done) => (sink.closed ? done() : sink.once('close', done)))
          rmSync(partial, { force: true })
          throw cause
        }
        ctx.out.done(`Downloaded ${asset.name} (${formatSize(asset.size)}) to ${path}.`, {
          id: asset.id,
          path,
          size: asset.size,
          sha256,
        })
      })
  },
}
