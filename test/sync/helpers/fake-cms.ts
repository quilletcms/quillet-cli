import { classify, type LocalEntry, type RemoteEntry } from './classify-mirror.js'

/** The request body `sync/diff` takes, as the CLI is supposed to send it. */
export interface DiffRequest {
  scope: Array<{ prefix: string; locales?: string[] }>
  documents: Array<{
    key: string
    locale: string
    hash: string
    lockHash?: string
    lockVersion?: number
  }>
}

const identity = (key: string, locale: string) => `${key}@${locale}`

const inScope = (scope: DiffRequest['scope'], key: string, locale: string) =>
  scope.some(
    (entry) => key.startsWith(entry.prefix) && (!entry.locales || entry.locales.includes(locale)),
  )

/**
 * `SyncService.diff`, reproduced from the service's own shape: every document the
 * client sent is classified against the server's row, and then every row inside the
 * scope the client did *not* mention is reported as `missing-local`.
 *
 * Written this way on purpose — the answer is computed from the request rather than
 * declared by the test — so a CLI that sends the wrong documents gets the wrong
 * verdicts here exactly as it would from the real API.
 */
export function answerDiff(body: unknown, remote: RemoteEntry[]) {
  const request = body as DiffRequest
  const rows = remote.filter((r) => inScope(request.scope, r.key, r.locale))
  const byIdentity = new Map(rows.map((r) => [identity(r.key, r.locale), r] as const))
  const sent = new Set<string>()
  const results = request.documents.map((document) => {
    const local: LocalEntry = {
      key: document.key,
      locale: document.locale,
      hash: document.hash,
      lockHash: document.lockHash,
      lockVersion: document.lockVersion,
    }
    if (!inScope(request.scope, document.key, document.locale)) {
      throw new Error(`the CLI sent ${document.key} (${document.locale}), which is out of scope`)
    }
    sent.add(identity(document.key, document.locale))
    const found = byIdentity.get(identity(document.key, document.locale)) ?? null
    return {
      key: document.key,
      locale: document.locale,
      status: classify(local, found),
      remoteVersion: found?.version ?? null,
      remoteHash: found?.hash ?? null,
    }
  })
  for (const row of rows) {
    if (sent.has(identity(row.key, row.locale))) continue
    results.push({
      key: row.key,
      locale: row.locale,
      status: classify(null, row),
      remoteVersion: row.version,
      remoteHash: row.hash,
    })
  }
  return { results }
}
