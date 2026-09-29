import { randomBytes } from 'node:crypto'
import { createReadStream, rmSync } from 'node:fs'
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, posix, resolve, sep } from 'node:path'
import { create, extract } from 'tar'
import { CliError } from '../api/errors.js'
import type { components } from '../api/schema.js'

export type DocumentView = components['schemas']['DocumentView']
export type VersionView = components['schemas']['VersionView']
export type AssetView = components['schemas']['AssetView']
export type FolderView = components['schemas']['FolderView']
export type EnvironmentView = components['schemas']['EnvironmentView']
export type ProjectView = components['schemas']['ProjectView']

/** What the archive says about itself (spec §8.1). Version 1 is frozen. */
export interface Manifest {
  format: 1
  cli: string
  apiUrl: string
  project: string
  createdAt: string
  counts: {
    environments: number
    documents: number
    versions: number
    assets: number
    bytes: number
  }
  skipped: Array<{ what: string; reason: string }>
}

/** One `envs/<env>/documents/<key>.<locale>.json` file: the view, the publish pointer, the history. */
export interface ArchivedDocument {
  document: DocumentView
  published: number | null
  versions: Array<VersionView & { body: unknown }>
}

export interface ArchiveWriter {
  file(path: string, content: string | Uint8Array): Promise<void>
  /** Writes `manifest.json`, packs a `.tgz` if that is the kind, and answers the archive's path. */
  finish(manifest: Manifest): Promise<string>
}

export interface ArchiveReader {
  manifest(): Promise<Manifest>
  json<T>(path: string): Promise<T>
  bytes(path: string): Promise<Uint8Array>
  /** Every archived path under `prefix`, sorted, with `/` whatever the platform uses on disk. */
  list(prefix: string): Promise<string[]>
  /**
   * Removes the temporary directory a `.tgz` was unpacked into. A directory archive is
   * read where it lies, so this does nothing to it. Safe to call twice.
   */
  close(): Promise<void>
}

export const MANIFEST = 'manifest.json'

/**
 * An asset id as the CMS mints one: RFC 4648 base32, lower-cased, 26 characters
 * (`assets/asset-id.ts`). An archive is a file somebody else may have written, and
 * its `assets/index.json` is what names the paths a restore reads and the ids an
 * upload puts in a URL — so every id is measured against this before it becomes
 * either.
 */
export const ASSET_ID = /^[a-z2-7]{26}$/

/** The id, or a refusal naming where the unusable one came from. */
export function requireAssetId(id: string, where: string): string {
  if (!ASSET_ID.test(id)) {
    throw new CliError(`${where} names ${JSON.stringify(id)}, which is not an asset id`)
  }
  return id
}

/**
 * The segments of a path inside an archive, refusing anything that could name a
 * file outside it: an empty, `.` or `..` segment, a leading separator, a drive
 * letter. Without this an asset id of `../../etc/passwd` in `assets/index.json`
 * would be read off the machine running the restore, and uploaded.
 */
function safePath(path: string, source: string): string[] {
  const segments = path.split(/[/\\]/)
  const escaping =
    segments.length === 0 ||
    segments.some((segment) => segment === '' || segment === '.' || segment === '..') ||
    /^[A-Za-z]:/.test(path)
  if (escaping) {
    throw new CliError(`${source} was asked for ${JSON.stringify(path)}, which is not a path in it`)
  }
  return segments
}

/** `envs/<env>/documents/<key>.<locale>.json` — the one place the layout is spelled out. */
export function documentPath(env: string, key: string, locale: string): string {
  return `envs/${env}/documents/${key}.${locale}.json`
}

/**
 * A `.tgz` is staged and unpacked under `os.tmpdir()`, and what lands there is a full
 * plain copy of the archive — private bytes included. Every one is tracked so that
 * `finish` and `close` remove it, and so that a run that ends before either of those
 * — a failed pack, a thrown command, a Ctrl-C — does not leave the copy behind. The
 * `.partial` a backup is built in beside its target is tracked the same way.
 */
const scratchDirs = new Set<string>()
let sweeping = false
let listening = false

/** Synchronous: nothing asynchronous runs on the way out. */
function sweep(): void {
  for (const left of scratchDirs) {
    try {
      rmSync(left, { recursive: true, force: true })
    } catch {
      // Best effort: the process is already leaving.
    }
  }
  scratchDirs.clear()
}

/**
 * A signal does not come back through Node, so `exit` alone would leave the copy on a
 * Ctrl-C. The handler sweeps, steps aside and raises the signal again, so the run still
 * ends the way that signal ends it — the shell sees 130, not a clean exit.
 */
function onSignal(signal: NodeJS.Signals): void {
  sweep()
  process.removeListener('SIGINT', onSignal)
  process.removeListener('SIGTERM', onSignal)
  listening = false
  process.kill(process.pid, signal)
}

/** Remembers `dir` so that a run ending without `finish` removes it. */
function track(dir: string): string {
  scratchDirs.add(dir)
  if (!sweeping) {
    sweeping = true
    process.on('exit', sweep)
  }
  if (!listening) {
    listening = true
    process.on('SIGINT', onSignal)
    process.on('SIGTERM', onSignal)
  }
  return dir
}

async function scratch(what: string): Promise<string> {
  return track(await mkdtemp(join(tmpdir(), `quillet-${what}-`)))
}

/**
 * Where a backup is built: beside its target, so the finished one can be renamed into
 * place on the same filesystem, and named `<target>.<hex>.partial` so that one left by
 * a kill no handler sees says what it is and can simply be deleted.
 */
const partialName = (target: string) => `${target}.${randomBytes(4).toString('hex')}.partial`

/**
 * A directory backup's tree. Its owner's alone: a backup holds drafts and private
 * files, which are not for every account on the machine.
 */
async function partial(target: string): Promise<string> {
  const dir = partialName(target)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  return track(dir)
}

async function discard(dir: string): Promise<void> {
  scratchDirs.delete(dir)
  await rm(dir, { recursive: true, force: true })
}

/** The scratch directories this process is still holding. */
export const scratchDirectories = (): string[] => [...scratchDirs]

async function writeInto(root: string, path: string, content: string | Uint8Array): Promise<void> {
  // The environment, key and locale in a path are the server's answers: the same
  // refusal a restore applies to what it reads, so a backup never writes outside itself.
  const file = join(root, ...safePath(path, 'the backup'))
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, content)
}

/**
 * Both kinds are built somewhere else and land on `finish`. A `.tgz` is staged in a
 * temporary directory and packed; a directory is built beside its target and renamed
 * over it, because writing in place over an older backup would keep every file the new
 * one no longer has — a deleted document would come back on restore. The pack lists
 * the files it wrote, sorted, so the tar's entry order is the archive's own and not the
 * filesystem's — two backups of an unchanged project differ only in `createdAt`
 * (spec §8.2).
 */
export function openWriter(out: string, kind: 'dir' | 'tgz'): ArchiveWriter {
  const target = resolve(out)
  const paths: string[] = []
  let staging: Promise<string> | undefined
  const root = () =>
    (staging ??= (async () => {
      await mkdir(dirname(target), { recursive: true })
      return kind === 'dir' ? partial(target) : scratch('backup')
    })())
  const file = async (path: string, content: string | Uint8Array) => {
    paths.push(path)
    await writeInto(await root(), path, content)
  }
  return {
    file,
    finish: async (manifest) => {
      await file(MANIFEST, JSON.stringify(manifest, null, 2) + '\n')
      const built = await root()
      if (kind === 'tgz') {
        // Packed beside the target and renamed over it, so a pack that fails keeps the
        // backup that was there. Created empty first, so the tar is never readable by
        // anyone but its owner, not even while it is being written.
        const packed = track(partialName(target))
        try {
          await writeFile(packed, '', { mode: 0o600 })
          await create({ gzip: true, cwd: built, file: packed, portable: true }, [...paths].sort())
          await rename(packed, target)
          scratchDirs.delete(packed)
        } catch (cause) {
          await discard(packed)
          throw cause
        } finally {
          // The archive is the tar; the staged copy goes, packed or not.
          await discard(built)
        }
      } else {
        // The old backup is moved aside, not removed: were it removed first, a rename
        // that then failed would leave nothing at `target` *and* let the exit sweep
        // take the new tree with it — both backups lost. Aside, the worst case is two
        // recognisable directories beside the target and nothing destroyed.
        const existing = await stat(target).catch(() => null)
        const previous = existing ? `${target}.${randomBytes(4).toString('hex')}.previous` : null
        if (previous) await rename(target, previous)
        // Untracked before the move, so that a failure below leaves the finished tree
        // on disk rather than having the sweep remove the only complete copy.
        scratchDirs.delete(built)
        try {
          await rename(built, target)
        } catch (cause) {
          if (previous) await rename(previous, target)
          throw cause
        }
        if (previous) await rm(previous, { recursive: true, force: true })
      }
      return target
    },
  }
}

const GZIP = [0x1f, 0x8b]

async function looksGzipped(path: string): Promise<boolean> {
  const head: number[] = []
  const stream = createReadStream(path, { start: 0, end: 1 })
  for await (const chunk of stream) head.push(...(chunk as Buffer))
  return head.length === 2 && head[0] === GZIP[0] && head[1] === GZIP[1]
}

/** Whether this file answers to another name too: a hard link somebody else also holds. */
async function shared(file: string): Promise<boolean> {
  const found = await lstat(file).catch(() => null)
  return found !== null && found.isFile() && found.nlink > 1
}

/**
 * Every file in the tree, as archive paths.
 *
 * `ownFilesOnly` drops hard-linked files as well as symbolic ones, so that a
 * directory archive's listing offers exactly what `read` will hand over. An unpacked
 * `.tgz` keeps them: node-tar confined every link it wrote, and this process wrote
 * that tree itself.
 */
async function walk(root: string, at = '', ownFilesOnly = false): Promise<string[]> {
  const entries = await readdir(join(root, at), { withFileTypes: true }).catch(() => [])
  const found: string[] = []
  for (const entry of entries) {
    const path = at ? posix.join(at, entry.name) : entry.name
    if (entry.isDirectory()) {
      found.push(...(await walk(root, path, ownFilesOnly)))
      continue
    }
    // A symbolic link is neither file nor directory here: it is not part of the
    // archive, whatever it points at.
    if (!entry.isFile()) continue
    if (ownFilesOnly && (await shared(join(root, path)))) continue
    found.push(path)
  }
  return found
}

function readerOver(root: string, source: string, unpackedInto?: string): ArchiveReader {
  // The root resolves to the same place on every read: once per reader, not per file.
  let resolved: Promise<string> | undefined
  const realRoot = () => (resolved ??= realpath(root))
  const read = async (path: string) => {
    // Outside the catch: a path that climbs out of the archive is a refusal of its
    // own, not "the archive holds no such file".
    const segments = safePath(path, source)
    const file = join(root, ...segments)
    // The lexical check above, and now the real one: a directory somebody else
    // wrote can hold `assets/<id>` as a link to any file on this machine, and a
    // restore would read it and upload it. Both sides through `realpath`, because
    // the root itself may sit under a link (`/var` on macOS).
    const base = await realRoot()
    const real = await realpath(file).catch(() => null)
    if (real === null) throw new CliError(`${source} holds no ${path}`)
    if (real !== base && !real.startsWith(base + sep)) {
      throw new CliError(`${source} was asked for ${JSON.stringify(path)}, which points outside it`)
    }
    // A hard link has no target to resolve: it *is* the file, at a path inside the
    // archive, and only the link count says the bytes answer to another name as well.
    // Only a directory archive can carry one somebody else made.
    if (!unpackedInto && (await shared(real))) {
      throw new CliError(
        `${source} holds ${JSON.stringify(path)} as a hard link; a directory backup is read only through files that are its own`,
      )
    }
    try {
      return await readFile(real)
    } catch {
      throw new CliError(`${source} holds no ${path}`)
    }
  }
  const json = async <T>(path: string): Promise<T> => {
    const text = (await read(path)).toString('utf8')
    try {
      return JSON.parse(text) as T
    } catch (cause) {
      throw new CliError(`${path} in ${source} is not valid JSON: ${(cause as Error).message}`)
    }
  }
  return {
    json,
    manifest: () => json<Manifest>(MANIFEST),
    bytes: async (path) => new Uint8Array(await read(path)),
    list: async (prefix) =>
      (await walk(root, '', !unpackedInto))
        .filter((path) => path.startsWith(prefix))
        .sort((a, b) => (a < b ? -1 : 1)),
    close: async () => {
      if (unpackedInto) await discard(unpackedInto)
    },
  }
}

/** A reader is only handed back for an archive this version of the format can read. */
async function verified(reader: ArchiveReader, source: string): Promise<ArchiveReader> {
  const manifest = await reader.manifest().catch(() => {
    throw new CliError(`${source} is not a Quillet backup: it holds no ${MANIFEST}`)
  })
  if (manifest.format !== 1) {
    throw new CliError(`${source} is a format ${manifest.format} archive; this CLI reads format 1`)
  }
  return reader
}

/**
 * A directory, or a gzipped tar of one — told apart by the magic bytes rather than the
 * name, so a `.tar.gz` or a downloaded file with no extension reads the same (spec §8.1).
 */
export async function openReader(path: string): Promise<ArchiveReader> {
  const target = resolve(path)
  const found = await stat(target).catch(() => null)
  if (!found) throw new CliError(`${target} does not exist`)
  if (found.isDirectory()) return verified(readerOver(target, target), target)
  if (!(await looksGzipped(target))) {
    throw new CliError(`${target} is neither a backup directory nor a gzipped tar of one`)
  }
  const into = await scratch('restore')
  const reader = readerOver(into, target, into)
  try {
    await extract({ cwd: into, file: target })
    return await verified(reader, target)
  } catch (cause) {
    // Nothing is handed back, so nothing can close it: the copy goes now.
    await reader.close()
    if (cause instanceof CliError) throw cause
    throw new CliError(`${target} could not be unpacked: ${(cause as Error).message}`, 1, { cause })
  }
}
