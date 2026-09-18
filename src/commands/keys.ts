import { must } from '../api/client.js'
import { UsageError } from '../api/errors.js'
import type { CommandGroup } from '../main.js'

const KINDS = ['cli', 'delivery'] as const
type Kind = (typeof KINDS)[number]

const SCOPES = ['content:read', 'content:write', 'content:publish', 'assets:private'] as const
type Scope = (typeof SCOPES)[number]

const kindOf = (value: string): Kind => {
  if ((KINDS as readonly string[]).includes(value)) return value as Kind
  throw new UsageError(`--kind must be one of ${KINDS.join(', ')}, got "${value}".`)
}

const scopesOf = (value: string): Scope[] => {
  const asked = value
    .split(',')
    .map((scope) => scope.trim())
    .filter((scope) => scope.length > 0)
  if (asked.length === 0) throw new UsageError('--scopes needs at least one scope.')
  for (const scope of asked) {
    if (!(SCOPES as readonly string[]).includes(scope)) {
      throw new UsageError(`Unknown scope "${scope}". The scopes are ${SCOPES.join(', ')}.`)
    }
  }
  return asked as Scope[]
}

/** A project's API keys. Minting and listing are owner routes (spec §6). */
export const keys: CommandGroup = {
  register(program, ctx) {
    const group = program.command('keys').description("a project's API keys")

    group
      .command('list')
      .description('every key of the project, revoked ones included')
      .action(async () => {
        const rows = must(
          await ctx.api().GET('/api/v1/projects/{project}/keys', {
            params: { path: { project: ctx.project() } },
          }),
        )
        ctx.out.list(rows, [
          { header: 'KEYID', value: (k) => k.keyId },
          { header: 'NAME', value: (k) => k.name },
          { header: 'KIND', value: (k) => k.kind },
          { header: 'SCOPES', value: (k) => k.scopes.join(',') },
          // A `cli` key with no environment works against every one of them.
          { header: 'ENV', value: (k) => k.env ?? 'all' },
          { header: 'LASTUSED', value: (k) => k.lastUsedAt },
        ])
      })

    group
      .command('create')
      .description('mint a key; --env binds it to one environment (personal token only)')
      .argument('<name>', 'what the key is called')
      .requiredOption('--kind <kind>', `one of ${KINDS.join(', ')}`)
      .requiredOption('--scopes <list>', `comma separated, from ${SCOPES.join(', ')}`)
      .option('--expires <iso>', 'when the key stops working, as an ISO timestamp')
      .action(async (name: string, opts: { kind: string; scopes: string; expires?: string }) => {
        const kind = kindOf(opts.kind)
        const scopes = scopesOf(opts.scopes)
        // `--env` is a global flag, so it is read where those are resolved. Only the
        // flag binds a key: QUILLET_ENV must not quietly narrow what is minted.
        const env = ctx.flags.env
        const minted = must(
          await ctx.api().POST('/api/v1/projects/{project}/keys', {
            params: { path: { project: ctx.project() } },
            body: {
              name,
              kind,
              scopes,
              ...(env ? { env } : {}),
              ...(opts.expires ? { expiresAt: opts.expires } : {}),
            },
          }),
        )
        if (ctx.flags.json) {
          return ctx.out.json({
            keyId: minted.keyId,
            secret: minted.secret,
            name: minted.name,
            kind: minted.kind,
            scopes: minted.scopes,
            env: minted.env,
            expiresAt: minted.expiresAt,
          })
        }
        // The secret is the whole of stdout, so `quillet keys create … > key` is the file.
        ctx.out.raw(minted.secret + '\n')
        if (!ctx.flags.quiet) {
          ctx.io.stderr(
            `Created ${minted.kind} key ${minted.keyId} (${minted.name}). The secret is shown once.\n`,
          )
        }
      })

    group
      .command('revoke')
      .description('revoke a key (personal token only)')
      .argument('<keyId>', "the key's public key id, as the listing reports it")
      .action(async (keyId: string) => {
        await ctx.confirm(`Revoke key ${keyId}?`)
        must(
          await ctx.api().DELETE('/api/v1/projects/{project}/keys/{keyId}', {
            params: { path: { project: ctx.project(), keyId } },
          }),
        )
        ctx.out.done(`Revoked key ${keyId}.`, { keyId })
      })
  },
}
