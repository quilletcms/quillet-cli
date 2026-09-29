import { once } from 'node:events'
import { createGzip } from 'node:zlib'
import { must, type Api } from '../api/client.js'
import { CliError } from '../api/errors.js'
import type { components, paths } from '../api/schema.js'
import {
  requireAssetId,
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
 * Every archived document of one environment, in the archive's own order, as the JSON
 * text the stage body carries. One file at a time: an archive may hold tens of
 * thousands, and reading them together ran out of file descriptors (EMFILE).
 */
async function* documentsOf(reader: ArchiveReader, env: string): AsyncGenerator<string> {
  for (const path of await reader.list(`envs/${env}/documents/`)) {
    yield JSON.stringify(await reader.json<ArchivedDocument>(path))
  }
}

/**
 * The archive as the stage route reads it, gzipped: the manifest, the environment
 * keys, the folders, the asset index and every environment's records — everything
 * but the asset bytes, which go up one at a time afterwards.
 *
 * Written into the gzip stream as it is read, so what is held is the compressed body
 * and one document, not every version of every document as objects, then as one
 * string, then as a copy of that string — which ran past V8's longest string on a
 * large archive before the server's own limit was ever reached.
 *
 * With a target environment the archive is narrowed to one: the directory whose
 * key matches the target, or the archive's default, filed under the *target's*
 * key, because the key of the record set is the environment the commit writes
 * into. Without one, every environment in the archive goes under its own key.
 */
export async function stageBody(
  reader: ArchiveReader,
  env?: string,
): Promise<{ body: Buffer; environments: StagedEnvironment[] }> {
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

  const head: Omit<StageBody, 'documents'> = {
    manifest: manifest as unknown as StageBody['manifest'],
    environments: environments.map((e) => ({ key: e.key })),
    folders: folders.map(({ id, name, parentId }) => ({ id, name, parentId })),
    assets: assets as unknown as StageBody['assets'],
  }
  const gzip = createGzip()
  const chunks: Buffer[] = []
  gzip.on('data', (chunk: Buffer) => chunks.push(chunk))
  const ended = once(gzip, 'end')
  const write = async (text: string) => {
    if (!gzip.write(text)) await once(gzip, 'drain')
  }

  // `head` closed off by `documents`, spelled out rather than stringified whole.
  await write(JSON.stringify(head).slice(0, -1) + ',"documents":{')
  const staged: StagedEnvironment[] = []
  for (const [i, { from, into }] of wanted.entries()) {
    await write(`${i ? ',' : ''}${JSON.stringify(into)}:[`)
    let count = 0
    for await (const document of documentsOf(reader, from)) {
      await write(`${count++ ? ',' : ''}${document}`)
    }
    await write(']')
    staged.push({ from, into, documents: count })
  }
  gzip.end('}}')
  await ended
  return { body: Buffer.concat(chunks), environments: staged }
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
      body: body as unknown as StageBody,
      bodySerializer: (value: unknown) => value as Buffer,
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
  await pool(missing, options.concurrency ?? IN_FLIGHT, async (rawId) => {
    // The id names a file in the archive and a path segment in the PUT below.
    const assetId = requireAssetId(rawId, `the import's list of missing assets`)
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
