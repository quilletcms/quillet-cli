#!/usr/bin/env node
import { createRequire } from 'node:module'
import { realIo } from './io.js'
import { run } from './main.js'

// The published version, read from the package rather than written here twice: it is
// the `User-Agent`, the `--version` answer and the `cli` field of every archive.
const { version } = createRequire(import.meta.url)('../package.json') as { version: string }

// A separate file from `main.ts` so the tests can import `run` without running it, and
// with no `import.meta.url === process.argv[1]` guard: through npm's bin symlink Node
// resolves the real path for the module while argv keeps the link, so such a guard is
// false exactly where it matters.
//
// The code is set, not exited with: `process.exit` drops whatever stdout still holds,
// and a pipe on macOS takes writes asynchronously, so `content list --json | jq` got
// the first 64 KiB and a success code. Nothing keeps the loop alive once `run` is done.
run(process.argv.slice(2), realIo(version)).then((code) => {
  process.exitCode = code
})
