import type { CommandGroup } from '../main.js'
import { assets } from './assets.js'
import { auth } from './auth.js'
import { backup } from './backup.js'
import { content } from './content.js'
import { envs } from './envs.js'
import { folders } from './folders.js'
import { projects } from './projects.js'
import { publish } from './publish.js'
import { schemas } from './schemas.js'
import { sync } from './sync.js'
import { types } from './types.js'

/**
 * Every group the CLI ships, in the order they appear in `quillet --help`.
 *
 * Registration order is help order, and the order is the shape of the job: sign in,
 * see where you are, work on content, publish it, describe it, generate its types,
 * manage its files, keep a repository in step with it, and take a backup.
 *
 * Projects, members and API keys are made on the dashboard; the CLI is pointed at a
 * project that already exists and works on what is inside it.
 */
export const groups: CommandGroup[] = [
  auth,
  projects,
  envs,
  content,
  publish,
  schemas,
  types,
  assets,
  folders,
  sync,
  backup,
]
