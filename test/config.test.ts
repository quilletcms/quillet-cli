import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { UsageError } from '../src/api/errors.js'
import {
  findConfigFile,
  loadConfig,
  readConfigFile,
  requireEnv,
  requireProject,
  requireSync,
  writeConfigFile,
} from '../src/config.js'

const dir = (files: Record<string, string> = {}) => {
  const root = mkdtempSync(join(tmpdir(), 'quillet-cli-cfg-'))
  for (const [n, c] of Object.entries(files)) {
    mkdirSync(join(root, n, '..'), { recursive: true })
    writeFileSync(join(root, n), c)
  }
  return root
}

describe('readConfigFile', () => {
  it('accepts the SDK timeout and fallback settings and still refuses an unknown key', () => {
    const file = join(
      dir({
        '.quilletrc':
          '{ "apiUrl": "https://cms.example.com", "project": "handbook", "timeout": 2, "fallback": { "stale": true } }',
      }),
      '.quilletrc',
    )
    expect(readConfigFile(file, {})).toEqual({
      apiUrl: 'https://cms.example.com',
      project: 'handbook',
    })
    expect(() =>
      readConfigFile(join(dir({ '.quilletrc': '{ "bogus": 1 }' }), '.quilletrc'), {}),
    ).toThrow(/unknown keys: bogus/)
  })

  it('does not look up a variable named only inside an SDK setting, but does for a key it reads', () => {
    const sdkOnly = join(
      dir({
        '.quilletrc':
          '{ "project": "handbook", "fallback": { "snapshot": "${SNAPSHOT_DIR}/site.json" }, "assets": { "path": "${ASSET_DIR}/media" } }',
      }),
      '.quilletrc',
    )
    expect(readConfigFile(sdkOnly, {})).toEqual({ project: 'handbook' })
    const read = join(
      dir({
        '.quilletrc': '{ "project": "${PROJECT}", "fallback": { "snapshot": "${SNAPSHOT_DIR}" } }',
      }),
      '.quilletrc',
    )
    expect(() => readConfigFile(read, {})).toThrow(/\$\{PROJECT\} .* is not set/)
  })

  it('reads the shared keys and the sync section, ignores the SDK keys, refuses key and unknowns', () => {
    const root = dir({
      '.quilletrc':
        '{ "apiUrl": "${CMS}", "project": "acme", "env": "main", "assets": { "mode": "proxy" }, "cache": { "ttl": 5 }, "sync": { "contentDir": "content", "scope": [{ "prefix": "docs/" }] } }',
    })
    expect(readConfigFile(join(root, '.quilletrc'), { CMS: 'https://cms.test' })).toEqual({
      apiUrl: 'https://cms.test',
      project: 'acme',
      env: 'main',
      sync: { contentDir: 'content', scope: [{ prefix: 'docs/' }] },
    })
    expect(() =>
      readConfigFile(join(dir({ '.quilletrc': '{ "key": { "id": "x" } }' }), '.quilletrc'), {}),
    ).toThrow(/QUILLET_MANAGEMENT_KEY/)
    expect(() =>
      readConfigFile(join(dir({ '.quilletrc': '{ "sinc": {} }' }), '.quilletrc'), {}),
    ).toThrow(/sinc/)
    expect(() =>
      readConfigFile(
        join(dir({ '.quilletrc': '{ "apiUrl": "${QUILLET_MANAGEMENT_KEY}" }' }), '.quilletrc'),
        { QUILLET_MANAGEMENT_KEY: 'a:b' },
      ),
    ).toThrow(/QUILLET_MANAGEMENT_KEY/)
  })
  it('validates the sync section', () => {
    expect(() =>
      readConfigFile(
        join(
          dir({ '.quilletrc': '{ "sync": { "scope": [{ "prefix": "docs" }] } }' }),
          '.quilletrc',
        ),
        {},
      ),
    ).toThrow(/prefix/)
    expect(() =>
      readConfigFile(join(dir({ '.quilletrc': '{ "sync": { "scope": [] } }' }), '.quilletrc'), {}),
    ).toThrow(/scope/)
    expect(
      readConfigFile(
        join(
          dir({
            '.quilletrc': '{ "sync": { "scope": [{ "prefix": "docs/", "locales": ["en-US"] }] } }',
          }),
          '.quilletrc',
        ),
        {},
      ).sync?.contentDir,
    ).toBe('content')
  })
  it('takes every prefix the CMS grammar allows, and refuses the rest', () => {
    // The loader and `init` share one predicate (`validPrefix`), so a scope written
    // by `init` is a scope this reads back: `_schemas/`, `_singletons/`, `_lakes/`
    // and dotted segments are all keys the CMS holds.
    const scope = readConfigFile(
      join(
        dir({
          '.quilletrc':
            '{ "sync": { "scope": [{ "prefix": "_schemas/" }, { "prefix": "_singletons/" }, { "prefix": "_lakes/" }, { "prefix": "docs/v1.2/" }, { "prefix": "docs/a_b-c/" }] } }',
        }),
        '.quilletrc',
      ),
      {},
    ).sync?.scope
    expect(scope?.map((entry) => entry.prefix)).toEqual([
      '_schemas/',
      '_singletons/',
      '_lakes/',
      'docs/v1.2/',
      'docs/a_b-c/',
    ])
    for (const prefix of ['Docs/', '_index/', 'docs/_schemas/', 'docs/_lakes/', '/', '_private/']) {
      expect(() =>
        readConfigFile(
          join(
            dir({ '.quilletrc': `{ "sync": { "scope": [{ "prefix": "${prefix}" }] } }` }),
            '.quilletrc',
          ),
          {},
        ),
      ).toThrow(/prefix/)
    }
  })
})

describe('loadConfig', () => {
  it('layers flags over env over file, validates slugs, never requires project or env', () => {
    const root = dir({
      '.quilletrc': '{ "apiUrl": "https://file.test", "project": "acme", "env": "dev" }',
    })
    const c = loadConfig(
      { env: 'main' },
      { cwd: root, env: { QUILLET_API_URL: 'https://env.test' } },
    )
    expect(c).toMatchObject({
      apiUrl: 'https://env.test',
      project: 'acme',
      env: 'main',
      file: join(root, '.quilletrc'),
    })
    expect(loadConfig({}, { cwd: dir(), env: {} })).toEqual({ file: null })
    expect(() => loadConfig({ project: 'Bad' }, { cwd: dir(), env: {} })).toThrow(/project/)
  })
  it('require* name every way to supply the value', () => {
    const c = loadConfig({}, { cwd: dir(), env: {} })
    expect(() => requireProject(c)).toThrow(UsageError)
    expect(() => requireProject(c)).toThrow(/--project.*QUILLET_PROJECT.*project/)
    expect(() => requireEnv(c)).toThrow(/--env.*QUILLET_ENV.*env/)
    expect(() => requireSync(c)).toThrow(/quillet init/)
  })
  it('QUILLET_CONFIG must exist', () => {
    expect(() => findConfigFile(dir(), { QUILLET_CONFIG: '/nope/.quilletrc' })).toThrow(
      /does not exist/,
    )
  })
})

describe('writeConfigFile', () => {
  it('creates or patches a JSON rc, preserving other keys', () => {
    const root = dir({
      '.quilletrc': '{ "apiUrl": "https://cms.test", "assets": { "mode": "signed" } }',
    })
    writeConfigFile(join(root, '.quilletrc'), {
      project: 'acme',
      sync: { contentDir: 'content', scope: [{ prefix: 'docs/' }] },
    })
    expect(JSON.parse(readFileSync(join(root, '.quilletrc'), 'utf8'))).toEqual({
      apiUrl: 'https://cms.test',
      assets: { mode: 'signed' },
      project: 'acme',
      sync: { contentDir: 'content', scope: [{ prefix: 'docs/' }] },
    })
    const fresh = join(dir(), '.quilletrc')
    writeConfigFile(fresh, { apiUrl: 'https://x.test' })
    expect(JSON.parse(readFileSync(fresh, 'utf8'))).toEqual({ apiUrl: 'https://x.test' })
  })
})
