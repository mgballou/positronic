import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'
import { herdrVersionCall } from '@positronic/runtime'
import type { InstallConfig, Harness } from './install-config.js'
import type { Command } from './command.js'
import { command } from './command.js'
import { releaseRoot } from './install-release.js'

export const binaries: Record<Harness, string> = { claude: 'claude', cursor: 'agent', copilot: 'copilot', codex: 'codex', pi: 'pi', opencode: 'opencode', agy: 'agy' }

function requireCommand(run: Command, program: string, args: string[], fix: string, cwd?: string): string {
  try {
    const value = run(program, args, cwd).trim()
    if (!value) throw new Error('empty response')
    return value
  } catch { throw new Error(`Prerequisite ${program} ${args.join(' ')} missing; fix: ${fix}`) }
}

/** The Node range the CLI and every scheduler job it writes must run on. */
export const NODE_RANGE = '>=24 <27'
/** Whether a version such as `24.1.0` or `v24.1.0` falls in {@link NODE_RANGE}. */
export const nodeInRange = (version: string): boolean => {
  const major = Number(/^v?(\d+)(?:\.|$)/.exec(version.trim())?.[1])
  return major >= 24 && major < 27
}

export async function prerequisites(config: InstallConfig, run: Command = command, node = process.versions.node, source = join(releaseRoot(), 'skeleton'), force = false): Promise<void> {
  if (!nodeInRange(node)) throw new Error(`Prerequisite Node ${NODE_RANGE} missing; fix: install Node 24, 25 or 26`)
  requireCommand(run, 'git', ['--version'], 'install git')
  requireCommand(run, 'git', ['config', 'user.name'], 'git config --global user.name "Your Name"')
  requireCommand(run, 'git', ['config', 'user.email'], 'git config --global user.email "you@example.com"')
  const herdr = herdrVersionCall()
  requireCommand(run, herdr.program, herdr.args, 'install herdr from https://herdr.dev')
  for (const h of new Set([config.chat.harness, ...config.tasks.harnesses])) requireCommand(run, binaries[h], ['--version'], `install and log in to ${h}`)
  if (config.recall) requireCommand(run, 'memex', ['--version'], 'install memex or set recall to false')
  await readdir(source)
  try {
    const files = await readdir(config.folder)
    if (files.length && !force) throw new Error('Folder is not empty; fix: choose an empty folder or use --force for this instance')
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
  }
}
