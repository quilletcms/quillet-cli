import { must } from '../api/client.js'
import { UsageError } from '../api/errors.js'
import type { CommandGroup, Context } from '../main.js'

const ROLES = ['viewer', 'editor', 'owner'] as const
type Role = (typeof ROLES)[number]

const roleOf = (value: string): Role => {
  if ((ROLES as readonly string[]).includes(value)) return value as Role
  throw new UsageError(`--role must be one of ${ROLES.join(', ')}, got "${value}".`)
}

const list = async (ctx: Context) =>
  must(
    await ctx.api().GET('/api/v1/projects/{project}/members', {
      params: { path: { project: ctx.project() } },
    }),
  )

/** Who works on a project, and in what role. Adding and removing are owner routes (spec §6). */
export const members: CommandGroup = {
  register(program, ctx) {
    const group = program.command('members').description('who works on the project')

    group
      .command('list')
      .description('everyone in the project')
      .action(async () => {
        ctx.out.list(await list(ctx), [
          { header: 'EMAIL', value: (m) => m.email },
          { header: 'NAME', value: (m) => m.name },
          { header: 'ROLE', value: (m) => m.role },
          { header: 'USERID', value: (m) => m.userId },
        ])
      })

    group
      .command('add')
      .description('add someone who already has an account (personal token only)')
      .argument('<email>', 'their email address')
      .requiredOption('--role <role>', `one of ${ROLES.join(', ')}`)
      .action(async (email: string, opts: { role: string }) => {
        const role = roleOf(opts.role)
        const view = must(
          await ctx.api().POST('/api/v1/projects/{project}/members', {
            params: { path: { project: ctx.project() } },
            body: { email, role },
          }),
        )
        ctx.out.done(`Added ${email} as ${role}.`, view)
      })

    group
      .command('remove')
      .description('remove someone from the project (personal token only)')
      .argument('<userId|email>', 'their user id, or the email address the listing shows')
      .action(async (who: string) => {
        // The listing is what turns an email into an id — and what names the person in
        // the question, so it is read whichever of the two was typed.
        const member = (await list(ctx)).find((m) => m.userId === who || m.email === who)
        if (!member) throw new UsageError(`No member of ${ctx.project()} matches "${who}".`)
        await ctx.confirm(`Remove ${member.email} from ${ctx.project()}?`)
        must(
          await ctx.api().DELETE('/api/v1/projects/{project}/members/{userId}', {
            params: { path: { project: ctx.project(), userId: member.userId } },
          }),
        )
        ctx.out.done(`Removed ${member.email}.`, { userId: member.userId })
      })
  },
}
