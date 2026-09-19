import { chmodSync, existsSync, readFileSync, statSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  parseKey,
  readStore,
  resolveCredential,
  storePath,
  writeStore,
} from '../src/credentials.js'
import { fakeIo } from './helpers/fake-io.js'

describe('store', () => {
  it('writes 0600 under <home>/.quillet and reads it back', () => {
    const io = fakeIo()
    writeStore(io, {
      'https://cms.test': { keyId: 'qk_1', secret: 'qs_1', savedAt: '2026-09-18T12:00:00.000Z' },
    })
    const p = storePath(io)
    expect(existsSync(p)).toBe(true)
    if (process.platform !== 'win32') expect(statSync(p).mode & 0o777).toBe(0o600)
    expect(readStore(io)['https://cms.test'].keyId).toBe('qk_1')
    expect(readFileSync(p, 'utf8')).toContain('"savedAt"')
  })
  it('re-tightens a store somebody left readable, on posix', () => {
    const io = fakeIo()
    writeStore(io, {})
    if (process.platform === 'win32') return
    // `mode` on the write only applies to a file being created, so a store that was
    // once 0644 would stay readable and the next read would refuse it.
    chmodSync(storePath(io), 0o644)
    expect(statSync(storePath(io)).mode & 0o777).toBe(0o644)
    writeStore(io, { 'https://cms.test': { keyId: 'qk_1', secret: 'qs_1', savedAt: 'x' } })
    expect(statSync(storePath(io)).mode & 0o777).toBe(0o600)
    expect(readStore(io)['https://cms.test'].keyId).toBe('qk_1')
  })

  it('refuses a readable store on posix and answers {} when absent', () => {
    const io = fakeIo()
    expect(readStore(io)).toEqual({})
    writeStore(io, {})
    if (process.platform !== 'win32') {
      chmodSync(storePath(io), 0o644)
      expect(() => readStore(io)).toThrow(/readable by others/)
    }
  })
})

describe('resolveCredential', () => {
  it('prefers --key, then QUILLET_MANAGEMENT_KEY, then the store entry for the url', () => {
    const io = fakeIo({ env: { QUILLET_MANAGEMENT_KEY: 'qk_env:qs_env' } })
    writeStore(io, { 'https://cms.test': { keyId: 'qk_s', secret: 'qs_s', savedAt: 'x' } })
    expect(resolveCredential(io, 'https://cms.test', 'qk_f:qs_f')).toEqual({
      keyId: 'qk_f',
      secret: 'qs_f',
    })
    expect(resolveCredential(io, 'https://cms.test')).toEqual({ keyId: 'qk_env', secret: 'qs_env' })
    expect(resolveCredential({ ...io, env: {} }, 'https://cms.test')).toEqual({
      keyId: 'qk_s',
      secret: 'qs_s',
    })
    expect(resolveCredential({ ...io, env: {} }, 'https://other.test')).toBeNull()
  })
  it('parseKey wants id:secret', () => {
    expect(parseKey('a:b:c')).toEqual({ keyId: 'a', secret: 'b:c' })
    expect(() => parseKey('nocolon')).toThrow(/keyId:secret/)
  })
})
