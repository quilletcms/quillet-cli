import { createApi, must } from '../api/client.js'
import { UsageError } from '../api/errors.js'
import type { components } from '../api/schema.js'
import { readStore, writeStore } from '../credentials.js'
import type { CommandGroup } from '../main.js'

type MeView = components['schemas']['MeView']

/**
 * Whoever the credential belongs to, without naming the CMS.
 *
 * `auth/me` answers a union: a person, with how they signed in, or a `cli` key,
 * with what it may reach (spec §4). A key has no person's name and no email, so
 * it is described by what it can do instead — the question someone typing
 * `whoami` against a key is actually asking.
 */
export function subjectOf(me: MeView): string {
  if (me.kind === 'key') {
    const scopes = me.scopes.length > 0 ? me.scopes.join(', ') : 'none'
    return (
      `cli key ${me.keyId} "${me.name}" on project ${me.project}, ` +
      `env ${me.env ?? 'all'}, scopes ${scopes}`
    )
  }
  return `${me.name} (${me.email})`
}

/** The line `whoami` prints: the subject, the CMS, and how a person got there. */
export function describeMe(me: MeView, apiUrl: string): string {
  const where = `${subjectOf(me)} at ${apiUrl}`
  return me.kind === 'key' ? where : `${where} (via ${me.via})`
}

/** Signing in, out, and asking whose credential is in force (spec §4). */
export const auth: CommandGroup = {
  register(program, ctx) {
    program
      .command('login')
      .description('store a personal token or a cli key for an API URL')
      .option('--key-id <id>', 'the key id; the secret is then read from stdin off a terminal')
      .action(async (opts: { keyId?: string }) => {
        const apiUrl = ctx.apiUrl()
        let keyId = opts.keyId
        let secret: string | undefined
        if (ctx.io.isTTY) {
          keyId ??= await ctx.io.prompt({ message: 'Key id' })
          secret = await ctx.io.prompt({ message: 'Secret', secret: true })
        } else {
          if (!keyId) {
            throw new UsageError('Off a terminal, pass --key-id and pipe the secret on stdin.')
          }
          secret = (await ctx.io.readStdin()).trim()
        }
        if (!keyId || !secret) throw new UsageError('A key id and a secret are needed.')
        // The pair is verified before it is stored, so a typo is a refusal rather than
        // a credential that fails on the next command.
        const probe = createApi({
          apiUrl,
          credential: { keyId, secret },
          fetch: ctx.io.fetch,
          version: ctx.io.version,
        })
        const me = must(await probe.GET('/api/v1/auth/me'))
        const store = readStore(ctx.io)
        store[apiUrl] = { keyId, secret, savedAt: ctx.io.now().toISOString() }
        writeStore(ctx.io, store)
        ctx.out.done(`Signed in to ${apiUrl} as ${subjectOf(me)}.`, {
          apiUrl,
          keyId,
          user: me,
        })
      })

    program
      .command('logout')
      .description('forget the stored token for an API URL')
      .action(() => {
        const apiUrl = ctx.apiUrl()
        const store = readStore(ctx.io)
        delete store[apiUrl]
        writeStore(ctx.io, store)
        ctx.out.done(`Signed out of ${apiUrl}.`, { apiUrl })
      })

    program
      .command('whoami')
      .description('who the credential in force is')
      .action(async () => {
        const me = must(await ctx.api().GET('/api/v1/auth/me'))
        ctx.out.done(describeMe(me, ctx.apiUrl()), me)
      })
  },
}
