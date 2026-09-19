import { gzipSync } from 'node:zlib'
import { must, type Api } from '../api/client.js'
import { CliError, errorFromEnvelope } from '../api/errors.js'
import type { components, paths } from '../api/schema.js'
import {
  type ArchiveReader,
  type ArchivedDocument,
  type AssetView,
  type EnvironmentView,
  type FolderView,
} from './archive.js'
import { pool } from './export.js'
import { archiveEnvFor, archiveEnvs } from './restore.js'

export type ImportStagedView = components['schemas']['ImportStagedView']
export type ImportStateView = components['schemas']['ImportStateView']
export type ImportCommitView = components['schemas']['ImportCommitView']

type StageBody = NonNullable<
  paths['/api/v1/projects/{project}/import']['post']['requestBody']
>['content']['application/json']

/** Four bodies in flight, as spec §8.3 sets it. */
const IN_FLIGHT = 4

/**
 * A well-formed id no import will ever have: what `hasImportRoute` asks about.
 *
 * Twenty-four hex characters, so the route's own `:importId` parsing is what
 * answers rather than a validation refusal about the shape of the id.
 */
export const PROBE_ID = 'aaaaaaaaaaaaaaaaaaaaaaaa'

/** What the archive's environments become on the wire, and what they came from. */
export interface StagedEnvironment {
  /** The environment directory inside the archive. */
  from: string
  /** The key it is staged under, which is the environment it will be written into. */
  into: string
  documents: number
}

export interface StagedArchive {
  staged: ImportStagedView
  environments: StagedEnvironment[]
}

/**
 * Whether this CMS has the import route at all (spec §8.3).
 *
 * `GET …/import/<a well-formed id nothing holds>`: a CMS that has the route
 * answers 404 in this API's envelope, because the id names no import. One that
 * does not answers 404 without an envelope, or 405 — a route table that has
 * never heard of `/import`. Anything else is this API talking, so it is
 * raised: a 403 here means the credential is short of a scope, which is worth
 * saying rather than reporting as an old CMS.
 */
export async function hasImportRoute(api: Api, project: string): Promise<boolean> {
  const result = await api.GET('/api/v1/projects/{project}/import/{importId}', {
    params: { path: { project, importId: PROBE_ID } },
  })
  if (result.response.ok) return true
  if (result.response.status === 405) return false
  if (result.response.status === 404) {
    const body = result.error as { error?: unknown } | undefined
    return Boolean(body && typeof body === 'object' && typeof body.error === 'string')
  }
  throw errorFromEnvelope(result.response.status, result.error)
}

/** Every archived document of one environment, in the archive's own order. */
async function documentsOf(reader: ArchiveReader, env: string): Promise<ArchivedDocument[]> {
  const paths = await reader.list(`envs/${env}/documents/`)
  return Promise.all(paths.map((path) => reader.json<ArchivedDocument>(path)))
}

/**
 * The archive as the stage route reads it: the manifest, the environment keys,
 * the folders, the asset index and every environment's records — everything but
 * the asset bytes, which go up one at a time afterwards.
 *
 * With a target environment the archive is narrowed to one: the directory whose
 * key matches the target, or the archive's default, filed under the *target's*
 * key, because the key of the record set is the environment the commit writes
 * into. Without one, every environment in the archive goes under its own key.
 */
export async function stageBody(
  reader: ArchiveReader,
  env?: string,
): Promise<{ body: StageBody; environments: StagedEnvironment[] }> {
  const manifest = await reader.manifest()
  const environments = await reader
    .json<EnvironmentView[]>('environments.json')
    .catch(() => [] as EnvironmentView[])
  const folders = await reader.json<FolderView[]>('folders.json').catch(() => [] as FolderView[])
  const assets = await reader.json<AssetView[]>('assets/index.json')

  const wanted = env ? [{ from: await archiveEnvFor(env, reader), into: env }] : []
  if (!env) {
    for (const key of await archiveEnvs(reader)) wanted.push({ from: key, into: key })
  }
  if (wanted.length === 0) throw new CliError('The archive holds no environment to restore.')

  const documents: StageBody['documents'] = {}
  const staged: StagedEnvironment[] = []
  for (const { from, into } of wanted) {
    const records = await documentsOf(reader, from)
    documents[into] = records as StageBody['documents'][string]
    staged.push({ from, into, documents: records.length })
  }
  return {
    body: {
      manifest: manifest as unknown as StageBody['manifest'],
      environments: environments.map((e) => ({ key: e.key })),
      folders: folders.map(({ id, name, parentId }) => ({ id, name, parentId })),
      assets: assets as unknown as StageBody['assets'],
      documents,
    },
    environments: staged,
  }
}

/**
 * Stages the archive: one gzipped JSON body, and nothing written into the
 * project yet. The answer says which asset bytes the server still needs and
 * which it already holds.
 *
 * Gzipped because the body is every version of every document with its body —
 * tens of megabytes of very compressible JSON — and the route decodes
 * `Content-Encoding: gzip` before it measures the body against its limit.
 */
export async function stage(
  api: Api,
  project: string,
  reader: ArchiveReader,
  options: { env?: string } = {},
): Promise<StagedArchive> {
  const { body, environments } = await stageBody(reader, options.env)
  const staged = must(
    await api.POST('/api/v1/projects/{project}/import', {
      params: { path: { project } },
      body,
      bodySerializer: (value: unknown) => gzipSync(Buffer.from(JSON.stringify(value), 'utf8')),
      headers: { 'content-encoding': 'gzip' },
    }),
  )
  return { staged, environments }
}

/** Where a staged import has got to; the answer a resumed upload reads. */
export async function state(api: Api, project: string, id: string): Promise<ImportStateView> {
  return must(
    await api.GET('/api/v1/projects/{project}/import/{importId}', {
      params: { path: { project, importId: id } },
    }),
  )
}

/**
 * The bytes of every asset the server is still missing, four at a time.
 *
 * The list comes from `GET …/import/:id` rather than from the stage answer, so
 * a restore interrupted half way through its uploads and re-run against the
 * same import sends only what has not arrived. Raw bytes with a
 * `Content-Length`: the archive's index already says what each file is, and the
 * route cannot bound a chunked body before reading it.
 */
export async function uploadNeeded(
  api: Api,
  project: string,
  id: string,
  reader: ArchiveReader,
  options: { concurrency?: number; progress?: (line: string) => void } = {},
): Promise<{ sent: number; skipped: number }> {
  const say = options.progress ?? (() => {})
  const before = await state(api, project, id)
  const missing = before.assets.missing
  const skipped = before.assets.needed.length - missing.length
  let sent = 0
  await pool(missing, options.concurrency ?? IN_FLIGHT, async (assetId) => {
    const bytes = await reader.bytes(`assets/${assetId}`)
    must(
      await api.PUT('/api/v1/projects/{project}/import/{importId}/assets/{id}', {
        params: { path: { project, importId: id, id: assetId } },
        body: bytes as unknown as string,
        bodySerializer: (value: unknown) => value as Uint8Array,
        headers: {
          'content-type': 'application/octet-stream',
          'content-length': String(bytes.byteLength),
        },
      }),
    )
    say(`uploaded ${assetId} (${++sent}/${missing.length})`)
  })
  return { sent, skipped }
}

/**
 * Writes the staged archive into the project, one transaction per environment.
 *
 * A 207 is an answer rather than a refusal — some environments committed and at
 * least one did not — so the status comes back with the view and the caller
 * decides what that means for the exit code.
 */
export async function commit(
  api: Api,
  project: string,
  id: string,
  environments?: string[],
): Promise<{ status: number; view: ImportCommitView }> {
  const result = await api.POST('/api/v1/projects/{project}/import/{importId}/commit', {
    params: { path: { project, importId: id } },
    body: environments ? { environments } : {},
  })
  return { status: result.response.status, view: must(result) }
}

/** Throws away the staged rows and every byte this import put in the store. */
export async function abort(api: Api, project: string, id: string): Promise<void> {
  must(
    await api.DELETE('/api/v1/projects/{project}/import/{importId}', {
      params: { path: { project, importId: id } },
    }),
  )
}
