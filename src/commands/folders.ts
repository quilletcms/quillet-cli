import { must } from '../api/client.js'
import { UsageError } from '../api/errors.js'
import type { components } from '../api/schema.js'
import type { CommandGroup, Context } from '../main.js'

type Folder = components['schemas']['FolderView']

const load = async (ctx: Context): Promise<Folder[]> =>
  must(
    await ctx.api().GET('/api/v1/projects/{project}/folders', {
      params: { path: { project: ctx.project() } },
    }),
  ).items

/** Siblings in name order, so two runs against the same project read the same. */
const byName = (a: Folder, b: Folder) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)

/** `docs/images` from the folder's own name and its parents'. */
function pathOf(folders: Folder[], id: string): string {
  const byId = new Map(folders.map((folder) => [folder.id, folder]))
  const names: string[] = []
  for (let at = byId.get(id); at; at = at.parentId ? byId.get(at.parentId) : undefined) {
    names.unshift(at.name)
  }
  return names.join('/')
}

/** An id passes through; a name path is walked segment by segment against the listing. */
function resolveIn(folders: Folder[], idOrPath: string): string {
  if (folders.some((folder) => folder.id === idOrPath)) return idOrPath
  let at: Folder | undefined
  for (const segment of idOrPath.split('/').filter((segment) => segment.length > 0)) {
    const parentId = at ? at.id : null
    at = folders.find((folder) => folder.parentId === parentId && folder.name === segment)
    if (!at) throw new UsageError(`No folder named "${segment}" in "${idOrPath}".`)
  }
  // Nothing was walked, so the value held no segment at all.
  if (!at) throw new UsageError('A folder id or a /-separated path is needed.')
  return at.id
}

/**
 * A folder id, or a `/`-separated path of folder names resolved through the listing.
 * `assets upload --folder` takes the same value, so both read it through here.
 */
export async function resolveFolder(ctx: Context, idOrPath: string): Promise<string> {
  return resolveIn(await load(ctx), idOrPath)
}

/** The media library's folders (spec §6). */
export const folders: CommandGroup = {
  register(program, ctx) {
    const group = program.command('folders').description("the media library's folders")

    group
      .command('list')
      .description('every folder, as a tree')
      .action(async () => {
        const all = await load(ctx)
        if (ctx.flags.json) return ctx.out.json(all)
        if (all.length === 0) return ctx.out.text('(none)\n')
        const ids = new Set(all.map((folder) => folder.id))
        const lines: string[] = []
        const walk = (parentId: string | null, depth: number) => {
          const children = all.filter((folder) =>
            parentId === null
              ? // A folder whose parent is not in the listing is shown at the root
                // rather than dropped: the tree always accounts for every folder.
                folder.parentId === null || !ids.has(folder.parentId)
              : folder.parentId === parentId,
          )
          for (const folder of [...children].sort(byName)) {
            lines.push(`${'  '.repeat(depth)}${folder.name}  (${folder.id})`)
            walk(folder.id, depth + 1)
          }
        }
        walk(null, 0)
        ctx.out.text(lines.join('\n') + '\n')
      })

    group
      .command('create')
      .description('create a folder, at the root or under another')
      .argument('<name>', 'what the folder is called')
      .option('--parent <idOrPath>', 'a folder id, or a /-separated path of folder names')
      .action(async (name: string, opts: { parent?: string }) => {
        let parentId: string | null = null
        let parentPath = ''
        if (opts.parent !== undefined) {
          // One listing answers both questions: which id the parent has, and what
          // the new folder's path will read as.
          const all = await load(ctx)
          parentId = resolveIn(all, opts.parent)
          parentPath = pathOf(all, parentId) + '/'
        }
        const view = must(
          await ctx.api().POST('/api/v1/projects/{project}/folders', {
            params: { path: { project: ctx.project() } },
            body: { name, parentId },
          }),
        )
        ctx.out.done(`Created folder ${parentPath}${name}.`, view)
      })

    group
      .command('rename')
      .description('rename a folder')
      .argument('<id>', "the folder's id, as the listing reports it")
      .argument('<name>', 'what it should be called')
      .action(async (folderId: string, name: string) => {
        const view = must(
          await ctx.api().PATCH('/api/v1/projects/{project}/folders/{folderId}', {
            params: { path: { project: ctx.project(), folderId } },
            body: { name },
          }),
        )
        ctx.out.done(`Renamed folder to ${name}.`, view)
      })

    group
      .command('delete')
      .description('delete an empty folder')
      .argument('<id>', "the folder's id, as the listing reports it")
      .action(async (folderId: string) => {
        // The listing names the folder in the question and in the summary; a delete
        // is not worth asking about by an id alone.
        const all = await load(ctx)
        const folder = all.find((candidate) => candidate.id === folderId)
        if (!folder) throw new UsageError(`No folder of ${ctx.project()} has the id "${folderId}".`)
        await ctx.confirm(`Delete folder ${pathOf(all, folderId)}?`)
        must(
          await ctx.api().DELETE('/api/v1/projects/{project}/folders/{folderId}', {
            params: { path: { project: ctx.project(), folderId } },
          }),
        )
        ctx.out.done(`Deleted folder ${folder.name}.`, { id: folderId })
      })
  },
}
