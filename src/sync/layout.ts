import { createHash } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { CliError, UsageError } from '../api/errors.js'
import type { SyncScope } from '../config.js'

export type DocType = 'json' | 'md' | 'text'

/** One document found in the working copy, with the sidecar that carries its metadata. */
export interface LocalDoc {
  key: string
  locale: string
  type: DocType
  path: string
  metaPath: string | null
}

/**
 * What the sidecar holds: everything about a document that is not its body, so a
 * Markdown file stays valid Markdown and a JSON file stays the body (spec §7.2).
 */
export interface Meta {
  title?: string | null
  order?: number
  tags?: string[]
  schema?: string | null
  searchable?: boolean | null
}

/** The order the sidecar's keys are written in, so a diff of one reads. */
const META_KEYS = ['title', 'order', 'tags', 'schema', 'searchable'] as const

const EXT: Record<DocType, string> = { json: 'json', md: 'md', text: 'txt' }
const TYPE_BY_EXT: Record<string, DocType> = { json: 'json', md: 'md', txt: 'text' }

/**
 * A key segment, as the CMS's `documents/key.util.ts` defines it: lowercase
 * alphanumerics, dots, dashes and underscores, starting with an alphanumeric.
 */
const SEGMENT = /^[a-z0-9][a-z0-9._-]*$/
const INDEX_SEGMENT = '_index'
/** The three reserved folders that are the holes in `SEGMENT`'s leading-underscore rule. */
const ROOT_FOLDERS = new Set(['_schemas', '_singletons', '_lakes'])
const MAX_KEY_LENGTH = 512
const MAX_KEY_DEPTH = 16

/**
 * A locale tag as the CMS's catalogue writes one: always a language *and* a
 * region — `en-US`, `uk-UA`, `es-419` — never a bare language.
 */
const LOCALE = /^[a-z]{2,3}-(?:[A-Z]{2}|\d{3})$/

/**
 * The key's segments, once the key and the locale are both ones the CMS could hold.
 *
 * Keys and locales come back from the server, and every path in the working copy is
 * built from them here: a `docs/..` key or an `en-US/../../x` locale would otherwise
 * name a file outside `contentDir` for a pull to write, or for a push to read and send.
 */
function segmentsOf(key: string, locale: string): string[] {
  const segments = key.split('/')
  if (!validKey(segments) || !LOCALE.test(locale)) {
    throw new CliError(
      `${JSON.stringify(key)} (${JSON.stringify(locale)}) is not a document key and locale the CMS can hold; nothing is written or read for it`,
    )
  }
  return segments
}

/** `<contentDir>/<key>.<locale>.<ext>`; a folder's `_index` is a document like any other. */
export function pathFor(contentDir: string, key: string, locale: string, type: DocType): string {
  const segments = segmentsOf(key, locale)
  const name = segments.pop() as string
  return join(contentDir, ...segments, `${name}.${locale}.${EXT[type]}`)
}

/** `<contentDir>/<key>.<locale>.meta.json`, beside the document it describes. */
export function metaPathFor(contentDir: string, key: string, locale: string): string {
  const segments = segmentsOf(key, locale)
  const name = segments.pop() as string
  return join(contentDir, ...segments, `${name}.${locale}.meta.json`)
}

/**
 * The CMS's key grammar, applied to the segments a path gave us.
 *
 * The one copy of `documents/key.util.ts`'s `parseKey` in this tool: `content`,
 * `publish` and `schemas` check a typed key against it too, so a key the CMS
 * accepts is a key the CLI sends — the root's `_index` included.
 */
export function validKey(segments: string[]): boolean {
  if (segments.length === 0 || segments.length > MAX_KEY_DEPTH) return false
  if (segments.join('/').length > MAX_KEY_LENGTH) return false
  return segments.every((segment, i) => {
    const last = i === segments.length - 1
    if (segment === INDEX_SEGMENT) return last
    if (ROOT_FOLDERS.has(segment) && i === 0) return !last
    return SEGMENT.test(segment)
  })
}

function split(contentDir: string, path: string): { segments: string[]; file: string } | null {
  const rel = relative(contentDir, path)
  if (!rel || rel === '.' || rel.startsWith('..') || isAbsolute(rel)) return null
  const segments = rel.split(sep)
  const file = segments.pop() as string
  return { segments, file }
}

/** The key and locale a `<name>.<locale>` base names, or `null` for anything else. */
function nameAndLocale(segments: string[], base: string): { key: string; locale: string } | null {
  const dot = base.lastIndexOf('.')
  if (dot <= 0) return null
  const locale = base.slice(dot + 1)
  if (!LOCALE.test(locale)) return null
  const key = [...segments, base.slice(0, dot)]
  if (!validKey(key)) return null
  return { key: key.join('/'), locale }
}

/** The document a path names, or `null` for a sidecar, a stray, or a name the CMS refuses. */
export function parsePath(
  contentDir: string,
  path: string,
): { key: string; locale: string; type: DocType } | null {
  const parts = split(contentDir, path)
  if (!parts) return null
  const dot = parts.file.lastIndexOf('.')
  if (dot <= 0) return null
  const type = TYPE_BY_EXT[parts.file.slice(dot + 1)]
  if (!type) return null
  // `intro.en-US.meta.json` falls out here: `meta` is not a locale.
  const found = nameAndLocale(parts.segments, parts.file.slice(0, dot))
  return found ? { ...found, type } : null
}

/** The document a `.meta.json` sidecar belongs to, or `null` if it is not one. */
function parseMetaPath(contentDir: string, path: string): { key: string; locale: string } | null {
  const parts = split(contentDir, path)
  if (!parts || !parts.file.endsWith('.meta.json')) return null
  return nameAndLocale(parts.segments, parts.file.slice(0, -'.meta.json'.length))
}

/**
 * Whether `raw` is a folder path the scope can hold: slash-terminated, every segment
 * legal, and the three reserved root folders allowed where the CMS allows them.
 *
 * Here rather than in `config.ts` because it is a fact about the key grammar above,
 * and `init` has to refuse a bad `--scope` before it writes one into the config.
 */
export function validPrefix(raw: string): boolean {
  if (!raw.endsWith('/') || raw === '/') return false
  const segments = raw.slice(0, -1).split('/')
  if (segments.length > MAX_KEY_DEPTH) return false
  return segments.every((segment, i) => {
    if (ROOT_FOLDERS.has(segment)) return i === 0
    return SEGMENT.test(segment)
  })
}

/** Whether this repository manages this document at all (CMS design §7.1). */
export function inScope(key: string, locale: string, scope: SyncScope[]): boolean {
  return scope.some(
    (entry) => key.startsWith(entry.prefix) && (!entry.locales || entry.locales.includes(locale)),
  )
}

/** Every file under `dir`, depth first, each directory's entries in name order. */
function walk(dir: string, found: string[]): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  )) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) walk(path, found)
    else if (entry.isFile()) found.push(path)
  }
  return found
}

/**
 * The working copy, split into the documents this repository manages and everything
 * else. A stray is never sent anywhere; `push` warns about it (CMS design §7.1).
 */
export function scanLocal(
  contentDir: string,
  scope: SyncScope[],
): { docs: LocalDoc[]; ignored: string[] } {
  if (!existsSync(contentDir) || !statSync(contentDir).isDirectory()) {
    return { docs: [], ignored: [] }
  }
  const files = walk(contentDir, [])
  const docs = new Map<string, LocalDoc>()
  const metas = new Map<string, string>()
  const ignored: string[] = []
  for (const path of files) {
    const parsed = parsePath(contentDir, path)
    if (parsed && inScope(parsed.key, parsed.locale, scope)) {
      const id = `${parsed.key}\t${parsed.locale}`
      const already = docs.get(id)
      // Two extensions for one document: `diff` would hash one and `push` upload the
      // other, so there is no safe guess to make. The person picks.
      if (already) {
        throw new UsageError(
          `two files for ${parsed.key} (${parsed.locale}): ${already.path} and ${path} — keep one`,
        )
      }
      docs.set(id, { ...parsed, path, metaPath: null })
      continue
    }
    const meta = parsed ? null : parseMetaPath(contentDir, path)
    if (meta && inScope(meta.key, meta.locale, scope)) {
      metas.set(`${meta.key}\t${meta.locale}`, path)
      continue
    }
    ignored.push(path)
  }
  // A sidecar with no document of its own describes nothing: it is a stray too.
  for (const [id, path] of metas) {
    const doc = docs.get(id)
    if (doc) doc.metaPath = path
    else ignored.push(path)
  }
  ignored.sort((a, b) => files.indexOf(a) - files.indexOf(b))
  return {
    docs: [...docs.values()].sort(
      (a, b) => a.key.localeCompare(b.key) || a.locale.localeCompare(b.locale),
    ),
    ignored,
  }
}

/** The file a document actually has on disk, found by trying the three extensions. */
export function localFile(
  contentDir: string,
  key: string,
  locale: string,
): { type: DocType; path: string } | null {
  for (const type of ['json', 'md', 'text'] as DocType[]) {
    const path = pathFor(contentDir, key, locale, type)
    if (existsSync(path)) return { type, path }
  }
  return null
}

/** The body as the hash and the API see it: a parsed object, or the string itself. */
export function readBody(doc: LocalDoc): unknown {
  const text = readFileSync(doc.path, 'utf8')
  if (doc.type !== 'json') return text
  try {
    return JSON.parse(text)
  } catch (cause) {
    throw new CliError(`${doc.path} is not valid JSON: ${(cause as Error).message}`)
  }
}

/**
 * The sidecar beside a document, exactly as it is written.
 *
 * An explicit `"title": null` is kept rather than dropped: it is how a sidecar says
 * "clear this", and parsing is not the place to decide that it says nothing. What
 * absent and `null` have in common is settled by `metaState`, which is what compares
 * and what sends.
 */
export function readMeta(contentDir: string, key: string, locale: string): Meta | null {
  const path = metaPathFor(contentDir, key, locale)
  if (!existsSync(path)) return null
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'))
  } catch (cause) {
    throw new CliError(`${path} is not valid JSON: ${(cause as Error).message}`)
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CliError(`${path} must hold one object of document metadata`)
  }
  const object = raw as Record<string, unknown>
  const unknown = Object.keys(object).filter(
    (k) => !META_KEYS.includes(k as (typeof META_KEYS)[number]),
  )
  if (unknown.length) throw new CliError(`${path} has unknown keys: ${unknown.join(', ')}`)
  const meta: Meta = {}
  for (const k of META_KEYS) {
    if (object[k] !== undefined) (meta as Record<string, unknown>)[k] = object[k]
  }
  return Object.keys(meta).length ? meta : null
}

/**
 * Every metadata field a document has, with the value that means "nothing set" for
 * each — which is also the value that *clears* it on the server: `null` for the three
 * nullable fields, `[]` for tags and `0` for order (`documents/inputs.ts`).
 *
 * The sidecar is the whole metadata state of a document, so a field it does not
 * mention is not "leave whatever is there", it is "there is nothing here". This turns
 * a partial sidecar into that complete statement, and it is what makes an absent key
 * and an explicit `null` the same thing everywhere it matters.
 */
export interface MetaState {
  title: string | null
  order: number
  tags: string[]
  schema: string | null
  searchable: boolean | null
}

export function metaState(meta: Meta | null): MetaState {
  return {
    title: meta?.title ?? null,
    order: meta?.order ?? 0,
    tags: meta?.tags ?? [],
    schema: meta?.schema ?? null,
    searchable: meta?.searchable ?? null,
  }
}

/**
 * The shortest sidecar that says the same thing: every field at its default dropped.
 *
 * What gets written to disk and recorded in the lock, so neither carries a line that
 * means nothing. Comparison goes through `metaState`, so a sidecar written this way
 * and one spelling its defaults out read as identical.
 */
export function normaliseMeta(meta: Meta | null): Meta | null {
  if (!meta) return null
  const state = metaState(meta)
  const out: Meta = {}
  if (state.title !== null) out.title = state.title
  if (state.order !== 0) out.order = state.order
  if (state.tags.length) out.tags = state.tags
  if (state.schema !== null) out.schema = state.schema
  if (state.searchable !== null) out.searchable = state.searchable
  return Object.keys(out).length ? out : null
}

/**
 * Refuses a `path` with a symbolic link anywhere between `contentDir` and its leaf.
 *
 * `writeFileSync` follows a link, and the scan does not list one, so a checked-out
 * `intro.en-US.md -> ~/.ssh/config` would look like absent local content that a pull
 * writes — at the other end of the link. `contentDir` itself may be a link: that is
 * the operator's own choice, not the working tree's.
 */
function assertNoLink(contentDir: string, path: string): void {
  const stop = resolve(contentDir)
  for (let at = resolve(path); at !== stop; at = dirname(at)) {
    if (lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new CliError(
        `${at} is a symbolic link; Quillet writes only regular files under ${stop}`,
      )
    }
    if (dirname(at) === at) break
  }
}

/** Writes one document and its sidecar, and answers the path it wrote. */
export function writeDoc(
  contentDir: string,
  key: string,
  locale: string,
  type: DocType,
  body: unknown,
  meta: Meta | null,
): string {
  if (type !== 'json' && typeof body !== 'string') {
    // `String(body)` would write "[object Object]" into a Markdown file and hash it
    // as a string, so the next diff would report a document nobody can explain.
    throw new CliError(
      `${key} (${locale}) is a ${type} document, so its body must be a string, not ${body === null ? 'null' : typeof body}`,
    )
  }
  const path = pathFor(contentDir, key, locale, type)
  const metaPath = metaPathFor(contentDir, key, locale)
  assertNoLink(contentDir, path)
  assertNoLink(contentDir, metaPath)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, type === 'json' ? JSON.stringify(body, null, 2) + '\n' : (body as string))
  const fields = normaliseMeta(meta)
  if (fields) writeFileSync(metaPath, JSON.stringify(fields, null, 2) + '\n')
  else rmSync(metaPath, { force: true })
  return path
}

// canonical() and contentHash() below are the CMS's own, copied verbatim from
// quillet-cms/apps/api/src/documents/content-hash.ts. Two implementations would
// eventually disagree, and the symptom would be a diff that reports every
// document as changed forever; this copy exists only because the CLI cannot
// import the API's source, and its unit test pins known bodies to known digests.

/**
 * `value` as JSON with every object's keys in sorted order.
 *
 * `JSON.stringify` preserves insertion order, which is not a property of the
 * content: parsing and re-serialising a body, editing it in a dashboard form,
 * or writing it back out of the CLI can all reorder keys without changing a
 * single value. Hashing the raw stringification would report all of those as
 * edits, which is exactly the noise the CLI's diff exists to avoid.
 *
 * Arrays keep their order, because in an array order *is* content.
 */
export function canonical(value: unknown): string {
  // `JSON.stringify` answers `undefined` — the value, not the string — for
  // `undefined` and for anything it cannot represent. A hash function must be
  // total, so those become a token no other value can produce: the *string*
  // "undefined" canonicalises to `"undefined"`, with the quotes.
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'undefined'
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  const keys = Object.keys(value as object).sort()
  return (
    '{' +
    keys
      .map((key) => JSON.stringify(key) + ':' + canonical((value as Record<string, unknown>)[key]))
      .join(',') +
    '}'
  )
}

/** The identity of a document's body: canonical JSON, sha256, hex. */
export function contentHash(content: unknown): string {
  return createHash('sha256').update(canonical(content)).digest('hex')
}
