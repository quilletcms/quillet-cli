import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
  existsSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CliError, UsageError } from '../../src/api/errors.js'
import {
  canonical,
  contentHash,
  inScope,
  localFile,
  metaPathFor,
  metaState,
  normaliseMeta,
  parsePath,
  pathFor,
  readBody,
  readMeta,
  scanLocal,
  validKey,
  validPrefix,
  writeDoc,
} from '../../src/sync/layout.js'

describe('paths', () => {
  it('maps key, locale and type to a file and back', () => {
    expect(pathFor('content', 'docs/guides/start', 'en-US', 'md')).toBe(
      join('content', 'docs', 'guides', 'start.en-US.md'),
    )
    expect(pathFor('content', 'landing/hero', 'de-DE', 'json')).toBe(
      join('content', 'landing', 'hero.de-DE.json'),
    )
    expect(pathFor('content', 'notes', 'en-US', 'text')).toBe(join('content', 'notes.en-US.txt'))
    expect(pathFor('content', 'docs/_index', 'en-US', 'json')).toBe(
      join('content', 'docs', '_index.en-US.json'),
    )
    expect(metaPathFor('content', 'docs/intro', 'en-US')).toBe(
      join('content', 'docs', 'intro.en-US.meta.json'),
    )
    expect(parsePath('content', join('content', 'docs', 'guides', 'start.en-US.md'))).toEqual({
      key: 'docs/guides/start',
      locale: 'en-US',
      type: 'md',
    })
    expect(parsePath('content', join('content', 'notes.en-US.txt'))).toEqual({
      key: 'notes',
      locale: 'en-US',
      type: 'text',
    })
    // `_index` is a folder's own settings document, so it is a document like any other.
    expect(parsePath('content', join('content', 'docs', '_index.en-US.json'))).toEqual({
      key: 'docs/_index',
      locale: 'en-US',
      type: 'json',
    })
    expect(parsePath('content', join('content', 'docs', 'intro.en-US.meta.json'))).toBeNull()
    expect(parsePath('content', join('content', 'README'))).toBeNull()
    expect(parsePath('content', join('content', 'docs', 'Bad Name.en-US.md'))).toBeNull()
    // A locale is always a language and a region (the CMS's catalogue), never a bare language.
    expect(parsePath('content', join('content', 'docs', 'intro.en.md'))).toBeNull()
    expect(parsePath('content', join('content', 'docs', 'intro.en-US.yaml'))).toBeNull()
    // `_index` only as the last segment, and nothing else may carry a leading underscore.
    expect(parsePath('content', join('content', '_index', 'intro.en-US.md'))).toBeNull()
    expect(parsePath('content', join('content', '_private', 'intro.en-US.md'))).toBeNull()
    expect(parsePath('content', join('content', '_singletons', 'settings.en-US.json'))).toEqual({
      key: '_singletons/settings',
      locale: 'en-US',
      type: 'json',
    })
    // Outside the content directory entirely.
    expect(parsePath('content', join('elsewhere', 'docs', 'intro.en-US.md'))).toBeNull()
  })

  it('refuses to name a file for a key or locale the CMS grammar refuses', () => {
    // A key and a locale come back from the server, and a path is built from them: one
    // that climbs out of the content directory must never become a file name.
    expect(() => pathFor('content', 'docs/../../pwned', 'en-US', 'json')).toThrow(CliError)
    expect(() => pathFor('content', '../pwned', 'en-US', 'md')).toThrow(CliError)
    expect(() => pathFor('content', 'docs/intro', 'en-US/../../../pwned', 'md')).toThrow(CliError)
    expect(() => metaPathFor('content', 'docs/..', 'en-US')).toThrow(CliError)
    expect(() => metaPathFor('content', 'docs/intro', '../x')).toThrow(CliError)
    expect(() => localFile('content', 'docs/intro', 'en-US/../../x')).toThrow(CliError)
  })
})

describe('inScope', () => {
  it('honours prefixes and locale narrowing', () => {
    const scope = [{ prefix: 'docs/' }, { prefix: 'landing/', locales: ['en-US'] }]
    expect(inScope('docs/intro', 'de-DE', scope)).toBe(true)
    expect(inScope('landing/hero', 'en-US', scope)).toBe(true)
    expect(inScope('landing/hero', 'de-DE', scope)).toBe(false)
    expect(inScope('blog/post', 'en-US', scope)).toBe(false)
    expect(inScope('docs', 'en-US', scope)).toBe(false)
  })
})

describe('scan, read, write', () => {
  it('scans the content dir into sorted docs and reports strays', () => {
    const root = mkdtempSync(join(tmpdir(), 'quillet-layout-'))
    const dir = join(root, 'content')
    mkdirSync(join(dir, 'docs'), { recursive: true })
    mkdirSync(join(dir, 'blog'), { recursive: true })
    writeFileSync(join(dir, 'docs', 'intro.en-US.md'), '# Hi')
    writeFileSync(join(dir, 'docs', 'intro.en-US.meta.json'), '{"title":"Intro","order":2}')
    writeFileSync(join(dir, 'docs', 'a.en-US.json'), '{"b":1,"a":[1,2]}')
    writeFileSync(join(dir, 'blog', 'p.en-US.md'), 'x')
    writeFileSync(join(dir, 'notes.txt'), 'x')
    const { docs, ignored } = scanLocal(dir, [{ prefix: 'docs/' }])
    expect(docs.map((d) => [d.key, d.locale, d.type, d.metaPath !== null])).toEqual([
      ['docs/a', 'en-US', 'json', false],
      ['docs/intro', 'en-US', 'md', true],
    ])
    expect(ignored.map((p) => p.replace(dir + '/', ''))).toEqual(['blog/p.en-US.md', 'notes.txt'])
    expect(readBody(docs[0])).toEqual({ b: 1, a: [1, 2] })
    expect(readBody(docs[1])).toBe('# Hi')
    const written = writeDoc(dir, 'docs/new', 'de-DE', 'json', { z: 1 }, { title: 'N' })
    expect(written).toBe(join(dir, 'docs', 'new.de-DE.json'))
    expect(scanLocal(dir, [{ prefix: 'docs/' }]).docs.map((d) => d.key)).toEqual([
      'docs/a',
      'docs/intro',
      'docs/new',
    ])
  })

  it('reports a meta sidecar with no document of its own as a stray', () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'quillet-layout-')), 'content')
    mkdirSync(join(dir, 'docs'), { recursive: true })
    writeFileSync(join(dir, 'docs', 'orphan.en-US.meta.json'), '{"title":"Nobody"}')
    const { docs, ignored } = scanLocal(dir, [{ prefix: 'docs/' }])
    expect(docs).toEqual([])
    expect(ignored).toEqual([join(dir, 'docs', 'orphan.en-US.meta.json')])
  })

  it('reports a document outside the scope locales as ignored', () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'quillet-layout-')), 'content')
    mkdirSync(join(dir, 'landing'), { recursive: true })
    writeFileSync(join(dir, 'landing', 'hero.en-US.json'), '{}')
    writeFileSync(join(dir, 'landing', 'hero.de-DE.json'), '{}')
    writeFileSync(join(dir, 'landing', 'hero.de-DE.meta.json'), '{"title":"Held"}')
    const { docs, ignored } = scanLocal(dir, [{ prefix: 'landing/', locales: ['en-US'] }])
    expect(docs.map((d) => d.locale)).toEqual(['en-US'])
    expect(ignored).toEqual([
      join(dir, 'landing', 'hero.de-DE.json'),
      join(dir, 'landing', 'hero.de-DE.meta.json'),
    ])
  })

  it('answers an empty scan for a content dir that does not exist', () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'quillet-layout-')), 'nothing')
    expect(scanLocal(dir, [{ prefix: 'docs/' }])).toEqual({ docs: [], ignored: [] })
  })

  it('writes json indented, md as-is, and adds or removes the sidecar', () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'quillet-layout-')), 'content')
    const json = writeDoc(dir, 'docs/a', 'en-US', 'json', { b: 1 }, { title: 'A', order: 3 })
    expect(readFileSync(json, 'utf8')).toBe('{\n  "b": 1\n}\n')
    expect(JSON.parse(readFileSync(metaPathFor(dir, 'docs/a', 'en-US'), 'utf8'))).toEqual({
      order: 3,
      title: 'A',
    })
    const md = writeDoc(dir, 'docs/b', 'en-US', 'md', '# Hi', null)
    expect(readFileSync(md, 'utf8')).toBe('# Hi')
    expect(existsSync(metaPathFor(dir, 'docs/b', 'en-US'))).toBe(false)
    // Meta that says nothing removes the sidecar rather than leaving an empty one behind.
    writeDoc(dir, 'docs/a', 'en-US', 'json', { b: 2 }, { title: null, tags: [] })
    expect(existsSync(metaPathFor(dir, 'docs/a', 'en-US'))).toBe(false)
  })

  it('refuses to write through a symbolic link, whether the file or a folder is one', () => {
    const outside = mkdtempSync(join(tmpdir(), 'quillet-outside-'))
    const canary = join(outside, 'canary.md')
    writeFileSync(canary, 'ORIGINAL')
    const dir = mkdtempSync(join(tmpdir(), 'quillet-layout-'))
    mkdirSync(join(dir, 'docs'))
    // A checked-out link where a document would go: the scan does not list it, so a
    // pull sees "no local file" and would write straight through to the target.
    symlinkSync(canary, join(dir, 'docs', 'intro.en-US.md'))
    expect(() => writeDoc(dir, 'docs/intro', 'en-US', 'md', '# Remote', null)).toThrow(CliError)
    expect(readFileSync(canary, 'utf8')).toBe('ORIGINAL')

    // A linked folder is the same hole one level up.
    symlinkSync(outside, join(dir, 'linked'))
    expect(() => writeDoc(dir, 'linked/page', 'en-US', 'md', '# Remote', null)).toThrow(
      /symbolic link/,
    )
    expect(existsSync(join(outside, 'page.en-US.md'))).toBe(false)

    // The sidecar is written through the same check.
    symlinkSync(canary, join(dir, 'docs', 'plain.en-US.meta.json'))
    expect(() => writeDoc(dir, 'docs/plain', 'en-US', 'md', '# Body', { title: 'T' })).toThrow(
      /symbolic link/,
    )
    expect(readFileSync(canary, 'utf8')).toBe('ORIGINAL')
  })

  it('reads a document whose body is not valid JSON as a CliError naming the file', () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'quillet-layout-')), 'content')
    mkdirSync(join(dir, 'docs'), { recursive: true })
    const path = join(dir, 'docs', 'bad.en-US.json')
    writeFileSync(path, '{ nope')
    const [doc] = scanLocal(dir, [{ prefix: 'docs/' }]).docs
    expect(() => readBody(doc)).toThrow(path)
  })
})

describe('the reserved shapes and dotted keys', () => {
  it('carries components, singletons and folder settings both ways', () => {
    expect(pathFor('content', '_schemas/hero', 'en-US', 'json')).toBe(
      join('content', '_schemas', 'hero.en-US.json'),
    )
    expect(pathFor('content', '_singletons/settings', 'en-US', 'json')).toBe(
      join('content', '_singletons', 'settings.en-US.json'),
    )
    expect(pathFor('content', 'docs/_index', 'en-US', 'json')).toBe(
      join('content', 'docs', '_index.en-US.json'),
    )
    // The environment root's own settings sit at the top of the content directory.
    expect(pathFor('content', '_index', 'en-US', 'json')).toBe(join('content', '_index.en-US.json'))
    expect(parsePath('content', join('content', '_schemas', 'hero.en-US.json'))).toEqual({
      key: '_schemas/hero',
      locale: 'en-US',
      type: 'json',
    })
    expect(parsePath('content', join('content', '_singletons', 'settings.en-US.json'))).toEqual({
      key: '_singletons/settings',
      locale: 'en-US',
      type: 'json',
    })
    expect(parsePath('content', join('content', '_index.en-US.json'))).toEqual({
      key: '_index',
      locale: 'en-US',
      type: 'json',
    })
    // A folder is not a document: `_schemas` and `_singletons` name no body of their own.
    expect(parsePath('content', join('content', '_schemas.en-US.json'))).toBeNull()
    expect(parsePath('content', join('content', '_singletons.en-US.json'))).toBeNull()
    // `_index` is a folder's settings, so it is only ever the last segment.
    expect(parsePath('content', join('content', 'docs', '_index', 'a.en-US.json'))).toBeNull()
  })

  it('accepts a dotted segment, which the CMS key grammar allows', () => {
    expect(pathFor('content', 'docs/v1.2/intro', 'en-US', 'md')).toBe(
      join('content', 'docs', 'v1.2', 'intro.en-US.md'),
    )
    expect(parsePath('content', join('content', 'docs', 'v1.2', 'intro.en-US.md'))).toEqual({
      key: 'docs/v1.2/intro',
      locale: 'en-US',
      type: 'md',
    })
    expect(parsePath('content', join('content', 'docs', 'release.notes.en-US.md'))).toEqual({
      key: 'docs/release.notes',
      locale: 'en-US',
      type: 'md',
    })
  })

  it('scans components, singletons and folder settings into documents', () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'quillet-layout-')), 'content')
    mkdirSync(join(dir, '_schemas'), { recursive: true })
    mkdirSync(join(dir, '_singletons'), { recursive: true })
    mkdirSync(join(dir, 'docs', 'guides'), { recursive: true })
    writeFileSync(join(dir, '_schemas', 'hero.en-US.json'), '{"type":"object"}')
    writeFileSync(join(dir, '_singletons', 'settings.en-US.json'), '{"a":1}')
    writeFileSync(join(dir, '_index.en-US.json'), '{"title":"Root"}')
    writeFileSync(join(dir, 'docs', '_index.en-US.json'), '{"title":"Docs"}')
    writeFileSync(join(dir, 'docs', 'guides', '_index.en-US.json'), '{"title":"Guides"}')
    writeFileSync(join(dir, 'docs', 'v1.2.en-US.md'), 'dotted')
    const scope = [{ prefix: '_schemas/' }, { prefix: '_singletons/' }, { prefix: 'docs/' }]
    expect(scanLocal(dir, scope).docs.map((d) => d.key)).toEqual([
      '_schemas/hero',
      '_singletons/settings',
      'docs/_index',
      'docs/guides/_index',
      'docs/v1.2',
    ])
    // The root `_index` belongs to no prefix, so a scope of folders leaves it alone.
    expect(scanLocal(dir, scope).ignored).toEqual([join(dir, '_index.en-US.json')])
  })

  it('takes _schemas/ and _singletons/ as scope prefixes, and _index under a folder', () => {
    const scope = [{ prefix: '_schemas/' }, { prefix: 'docs/' }]
    expect(inScope('_schemas/hero', 'en-US', scope)).toBe(true)
    expect(inScope('_singletons/settings', 'en-US', scope)).toBe(false)
    expect(inScope('docs/_index', 'en-US', scope)).toBe(true)
    expect(inScope('docs/guides/_index', 'en-US', scope)).toBe(true)
  })

  it('carries a data lake both ways, and refuses the folder alone', () => {
    expect(pathFor('content', '_lakes/checkout-errors', 'en-US', 'json')).toBe(
      join('content', '_lakes', 'checkout-errors.en-US.json'),
    )
    expect(parsePath('content', join('content', '_lakes', 'checkout-errors.en-US.json'))).toEqual({
      key: '_lakes/checkout-errors',
      locale: 'en-US',
      type: 'json',
    })
    expect(validKey(['_lakes', 'checkout-errors'])).toBe(true)
    // `_lakes` is a folder and names no document; nor is it a folder anywhere but the root.
    expect(validKey(['_lakes'])).toBe(false)
    expect(validKey(['docs', '_lakes', 'x'])).toBe(false)
    expect(parsePath('content', join('content', '_lakes.en-US.json'))).toBeNull()
  })

  it('scans a lake into a document in any locale, and leaves the locale rule to the API', () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'quillet-layout-')), 'content')
    mkdirSync(join(dir, '_lakes'), { recursive: true })
    writeFileSync(
      join(dir, '_lakes', 'checkout-errors.en-US.json'),
      '{"done":{"$ref":"common/done"}}',
    )
    // A lake has no translations, but refusing this one is the API's call (a 422 on
    // push), so the scan keeps it a document rather than leaving it behind as a stray.
    writeFileSync(join(dir, '_lakes', 'checkout-errors.uk-UA.json'), '{}')
    const scan = scanLocal(dir, [{ prefix: '_lakes/' }])
    expect(scan.docs.map((d) => `${d.key} ${d.locale}`)).toEqual([
      '_lakes/checkout-errors en-US',
      '_lakes/checkout-errors uk-UA',
    ])
    expect(scan.ignored).toEqual([])
  })
})

describe('two files for one document', () => {
  it('refuses rather than picking one, naming both paths', () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'quillet-layout-')), 'content')
    mkdirSync(join(dir, 'docs'), { recursive: true })
    writeFileSync(join(dir, 'docs', 'intro.en-US.json'), '{}')
    writeFileSync(join(dir, 'docs', 'intro.en-US.md'), '# Hi')
    // Left to itself, `diff` would hash one and `push` would upload the other.
    expect(() => scanLocal(dir, [{ prefix: 'docs/' }])).toThrow(UsageError)
    expect(() => scanLocal(dir, [{ prefix: 'docs/' }])).toThrow(
      /two files for docs\/intro \(en-US\)/,
    )
    expect(() => scanLocal(dir, [{ prefix: 'docs/' }])).toThrow(/intro\.en-US\.json/)
    expect(() => scanLocal(dir, [{ prefix: 'docs/' }])).toThrow(/intro\.en-US\.md/)
  })
})

describe('writeDoc on a body the file cannot hold', () => {
  it('refuses a non-string md or text body rather than writing [object Object]', () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'quillet-layout-')), 'content')
    expect(() => writeDoc(dir, 'docs/a', 'en-US', 'md', { title: 'T' }, null)).toThrow(
      'docs/a (en-US) is a md document, so its body must be a string, not object',
    )
    expect(() => writeDoc(dir, 'docs/b', 'en-US', 'text', 3, null)).toThrow('not number')
    expect(() => writeDoc(dir, 'docs/c', 'en-US', 'text', null, null)).toThrow('not null')
    expect(existsSync(join(dir, 'docs', 'a.en-US.md'))).toBe(false)
    // A json document takes any body at all.
    expect(() => writeDoc(dir, 'docs/d', 'en-US', 'json', { title: 'T' }, null)).not.toThrow()
  })
})

describe('validPrefix', () => {
  it('accepts a folder path and the two reserved roots, and refuses the rest', () => {
    expect(validPrefix('docs/')).toBe(true)
    expect(validPrefix('docs/guides/')).toBe(true)
    expect(validPrefix('docs/v1.2/')).toBe(true)
    expect(validPrefix('_schemas/')).toBe(true)
    expect(validPrefix('_singletons/')).toBe(true)
    expect(validPrefix('docs')).toBe(false)
    expect(validPrefix('/')).toBe(false)
    expect(validPrefix('Docs/')).toBe(false)
    expect(validPrefix('docs//guides/')).toBe(false)
    expect(validPrefix('../')).toBe(false)
    expect(validPrefix('docs/_schemas/')).toBe(false)
    expect(validPrefix('_private/')).toBe(false)
  })

  it('accepts _lakes/ at the root only', () => {
    expect(validPrefix('_lakes/')).toBe(true)
    expect(validPrefix('docs/_lakes/')).toBe(false)
    expect(validPrefix('_lakes')).toBe(false)
  })
})

describe('metaState and normaliseMeta', () => {
  it('reads a sidecar as a complete statement, absent and null alike', () => {
    expect(metaState(null)).toEqual({
      title: null,
      order: 0,
      tags: [],
      schema: null,
      searchable: null,
    })
    expect(metaState({ title: null })).toEqual(metaState({}))
    expect(metaState({ order: 2, tags: ['x'] })).toEqual({
      title: null,
      order: 2,
      tags: ['x'],
      schema: null,
      searchable: null,
    })
    // `false` is a value, not a default: it is not the same as inheriting.
    expect(metaState({ searchable: false }).searchable).toBe(false)
  })

  it('writes the shortest sidecar that says the same thing', () => {
    expect(normaliseMeta({ title: null, order: 0, tags: [], schema: null })).toBeNull()
    expect(normaliseMeta({ title: 'T', order: 0 })).toEqual({ title: 'T' })
    expect(normaliseMeta({ searchable: false })).toEqual({ searchable: false })
    expect(normaliseMeta(null)).toBeNull()
  })

  it('keeps an explicit null in a sidecar rather than dropping it while parsing', () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'quillet-layout-')), 'content')
    mkdirSync(join(dir, 'docs'), { recursive: true })
    writeFileSync(join(dir, 'docs', 'a.en-US.meta.json'), '{"title":null,"order":2}')
    expect(readMeta(dir, 'docs/a', 'en-US')).toEqual({ title: null, order: 2 })
  })
})

describe('canonical and contentHash', () => {
  it('matches the CMS rule: sorted object keys, ordered arrays, undefined token', () => {
    expect(canonical({ b: 1, a: [2, { d: 1, c: 2 }] })).toBe('{"a":[2,{"c":2,"d":1}],"b":1}')
    expect(canonical(undefined)).toBe('undefined')
    expect(canonical('undefined')).toBe('"undefined"')
    expect(canonical(null)).toBe('null')
    // Pinned digests, computed once with the CMS's own content-hash.ts:
    expect(contentHash('# Hi')).toBe(
      'e3269d4be7fad6715a9e6c042de92d0d42e3f368732d3eed0f7920c8529026c3',
    )
    expect(contentHash({ title: 'T' })).toBe(
      '6d05dcd7395808f66309c9411db93fdc57fb861efc95938239e2459de048f547',
    )
  })
})
