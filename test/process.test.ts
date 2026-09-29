import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

// What only a real process shows: how the CLI leaves when stdout is a pipe. The source
// is compiled into a scratch directory rather than `dist`, so a test run never races a
// build, and the bin is run exactly as npm links it.
const ROOT = resolve(import.meta.dirname, '..')
let dir: string
let server: Server
let apiUrl: string

/** A body far past a pipe's buffer, so exiting before it drains would cut it short. */
const big = Object.fromEntries(
  Array.from({ length: 20_000 }, (_, i) => [`field${i}`, 'x'.repeat(80)]),
)

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'quillet-process-'))
  execFileSync(
    process.execPath,
    [
      join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc'),
      '-p',
      join(ROOT, 'tsconfig.build.json'),
      '--outDir',
      join(dir, 'dist'),
      '--incremental',
      'false',
      '--declaration',
      'false',
    ],
    { stdio: 'inherit' },
  )
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ type: 'module', version: '0.0.0' }))
  symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'))
  server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json')
    if (req.url?.startsWith('/api/v1/projects/acme/envs/main/documents/docs/big')) {
      res.end(JSON.stringify({ key: 'docs/big', locale: 'en-US', type: 'json', content: big }))
    } else {
      res.statusCode = 404
      res.end(JSON.stringify({ error: 'not_found', message: 'none' }))
    }
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}, 120_000)

afterAll(async () => {
  await new Promise((done) => server?.close(done))
  if (dir) rmSync(dir, { recursive: true, force: true })
})

/** Runs the compiled bin with stdout as a pipe, and answers what came through it. */
function quillet(args: string[]): Promise<{ code: number | null; stdout: string }> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [join(dir, 'dist', 'cli.js'), ...args], {
      env: {
        PATH: process.env.PATH,
        QUILLET_HOME: dir,
        QUILLET_API_URL: apiUrl,
        QUILLET_PROJECT: 'acme',
        QUILLET_ENV: 'main',
        QUILLET_LOCALE: 'en-US',
        QUILLET_MANAGEMENT_KEY: 'qk_test:qs_test_secret',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const chunks: Buffer[] = []
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk))
    child.on('error', fail)
    child.on('close', (code) => done({ code, stdout: Buffer.concat(chunks).toString('utf8') }))
  })
}

describe('the process', () => {
  it('hands a pipe every byte of a large --json answer before it exits', async () => {
    const { code, stdout } = await quillet(['content', 'get', 'docs/big', '--json'])
    expect(code).toBe(0)
    expect(stdout.length).toBeGreaterThan(1_000_000)
    expect(JSON.parse(stdout)).toEqual(big)
  }, 60_000)

  it('leaves with the command’s own code when it fails', async () => {
    const { code } = await quillet(['content', 'get', 'docs/missing', '--json'])
    expect(code).not.toBe(0)
    expect(code).not.toBeNull()
  }, 60_000)
})
