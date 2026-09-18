// Copies the CMS's openapi.json into this repository and regenerates the wire
// types. Usage: npm run api:sync -- /path/to/quillet-cms/openapi.json
import { copyFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { execSync } from 'node:child_process'

const source = process.argv[2]
if (!source) {
  console.error('usage: npm run api:sync -- <path to quillet-cms/openapi.json>')
  process.exit(1)
}
copyFileSync(resolve(source), resolve('openapi.json'))
execSync('npm run api:types', { stdio: 'inherit' })
console.log('openapi.json and src/api/schema.ts refreshed')
