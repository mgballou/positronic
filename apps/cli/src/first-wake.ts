import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { herdrSession, replaceFile, runHerdr } from '@positronic/runtime'
import type { InstallConfig } from './install-config.js'
import type { Command } from './command.js'
import { preamble } from './preamble.js'
import { writeCapabilities } from './capabilities.js'
import { scopeEnvironment } from './instance-scope.js'
import { namesFor } from '../../../packages/deciding/src/names.js'
import { stateDir } from './control.js'
import type { Env } from './control.js'
import { repairCommand } from './command.js'

export function requestFirstWake(config: InstallConfig, run: Command): void {
  runHerdr(run, herdrSession(config), 'agent', 'prompt', namesFor(config.name).chatPane,
    `${preamble(config, undefined, 'chat-pane')}Read FIRST-WAKE.md. Ask only what the person knows, fill the blanks, update tests that pin changed defaults, and run ${repairCommand(config, 'first-wake')} as your last step. End only after the suite is green.`)
}

export async function finishFirstWake(config: InstallConfig, home: string, run: Command, env: Env = process.env): Promise<string> {
  await writeCapabilities(config, home)
  const output = run(process.execPath, ['--test', '--test-reporter=tap'], config.folder, { ...process.env, ...scopeEnvironment(config) })
  const state = stateDir(config.name, env, home)
  await mkdir(state, { recursive: true })
  await replaceFile(join(state, 'first-wake.json'), `${JSON.stringify({ complete: true, folder: config.folder })}\n`)
  return output
}
