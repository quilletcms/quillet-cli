import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CliError } from '../../src/api/errors.js'
import { LOCK_FILE, lockKey, readLock, writeLock } from '../../src/sync/lock.js'

const temp = () => mkdtempSync(join(tmpdir(), 'quillet-lock-'))

describe('lockKey', () => {
  it('joins a key and a locale with a tab, which neither may hold', () => {
    expect(lockKey('a', 'b')).toBe('a\tb')
  })
})

describe('readLock', () => {
  it('answers an empty lock when there is no file', () => {
    expect(readLock(temp())).toEqual({})
  })

  it('round trips what was written', () => {
    const dir = temp()
    const lock = { 'docs/intro\ten-US': { version: 4, hash: 'a'.repeat(64) } }
    writeLock(dir, lock)
    expect(readLock(dir)).toEqual(lock)
  })

  it('refuses a file that is not valid JSON, naming it', () => {
    const dir = temp()
    writeFileSync(join(dir, LOCK_FILE), '{ nope')
    expect(() => readLock(dir)).toThrow(CliError)
    expect(() => readLock(dir)).toThrow(join(dir, LOCK_FILE))
  })

  it('round trips the sidecar fields an entry records', () => {
    const dir = temp()
    const lock = {
      'docs/intro\ten-US': {
        version: 4,
        hash: 'a'.repeat(64),
        meta: { title: 'Intro', order: 2, tags: ['x'] },
      },
    }
    writeLock(dir, lock)
    expect(readLock(dir)).toEqual(lock)
  })

  it('refuses an entry whose meta is not an object, naming the file', () => {
    const dir = temp()
    writeFileSync(
      join(dir, LOCK_FILE),
      JSON.stringify({ 'docs/a\ten-US': { version: 1, hash: 'a', meta: 'nope' } }),
    )
    expect(() => readLock(dir)).toThrow(join(dir, LOCK_FILE))
  })

  it('refuses a file that is not an object of entries, naming it', () => {
    const dir = temp()
    writeFileSync(join(dir, LOCK_FILE), '[]')
    expect(() => readLock(dir)).toThrow(join(dir, LOCK_FILE))
    writeFileSync(join(dir, LOCK_FILE), '{"docs/a\\ten-US":{"version":"4"}}')
    expect(() => readLock(dir)).toThrow(join(dir, LOCK_FILE))
  })
})

describe('writeLock', () => {
  it('sorts the keys whatever order they were added in, and ends with a newline', () => {
    const dir = temp()
    writeLock(dir, {
      'docs/z\ten-US': { version: 1, hash: 'z'.repeat(64) },
      'docs/a\tde-DE': { version: 2, hash: 'a'.repeat(64) },
      'docs/a\ten-US': { version: 3, hash: 'b'.repeat(64) },
    })
    const text = readFileSync(join(dir, LOCK_FILE), 'utf8')
    expect(text.endsWith('\n')).toBe(true)
    expect(Object.keys(JSON.parse(text))).toEqual([
      'docs/a\tde-DE',
      'docs/a\ten-US',
      'docs/z\ten-US',
    ])
    expect(text.split('\n')[1]).toBe('  "docs/a\\tde-DE": {')
  })

  it('creates the directory it writes into', () => {
    const dir = join(temp(), 'nested', 'deeper')
    writeLock(dir, {})
    expect(readLock(dir)).toEqual({})
  })
})
