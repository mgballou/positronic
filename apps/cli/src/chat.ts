import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { mkdir, realpath } from 'node:fs/promises'
import { setTimeout } from 'node:timers/promises'
import { dirname } from 'node:path'
import { argsFor, gitEnvFor, gitGrantArgsFor, grantsGitPaths } from '@positronic/deciding'
import { gitGrantsFor, gitPathsFor, herdrCall, herdrSession, recordAgyWorkspaceTrust, runHerdr } from '@positronic/runtime'
import type { HerdrSession } from '@positronic/runtime'
import { defaultLocksRoot, machineLocks } from '@positronic/locks'
import { scopeEnvironment } from './instance-scope.js'
import { chatSettings, runSettings } from './install-config.js'
import type { InstallConfig, Harness } from './install-config.js'
import { launchRoot } from './install-config.js'
import type { Command } from './command.js'
import { command } from './command.js'
import { namesFor } from '../../../packages/deciding/src/names.js'
import { trustClaudeFolder } from './trust.js'
import { AGY_READY_PATTERN } from './herdr-task.js'
import { repairCommand, shellQuote } from './repair-command.js'

export { shellQuote } from './repair-command.js'

export const rootVariables: Partial<Record<Harness, string>> = {
  claude: 'CLAUDE_CONFIG_DIR', cursor: 'CURSOR_CONFIG_DIR', copilot: 'COPILOT_HOME',
  codex: 'CODEX_HOME', pi: 'PI_CODING_AGENT_DIR', opencode: 'OPENCODE_CONFIG_DIR',
}
export type BootSession = (session: HerdrSession) => Promise<void>
const bootSession: BootSession = async session => {
  await new Promise<void>((resolve, reject) => {
    const server = herdrCall(session, 'server')
    const child = spawn(server.program, server.args, { detached: true, stdio: 'ignore' })
    child.once('error', reject)
    child.once('spawn', () => { child.unref(); resolve() })
  })
}

export const startRecipe = (config: InstallConfig, invocation?: readonly string[]): string =>
  repairCommand(config, 'start', undefined, invocation)
export const nextStep = (config: InstallConfig, invocation?: readonly string[]): string => {
  const settings = runSettings(config)
  const chat = chatSettings(config)
  return `Chat ${config.name} uses ${config.chat.harness} with ${chat.model ?? 'its default model'} at ${chat.effort}; run pane uses Claude ${settings.model} at ${settings.effort}. Attach: herdr session attach ${shellQuote(config.session)}\nRestart: ${startRecipe(config, invocation)}\n`
}

async function ensureSession(session: HerdrSession, run: Command, boot: BootSession): Promise<void> {
  try { runHerdr(run, session, 'workspace', 'list'); return } catch { /* create this namespace */ }
  await boot(session)
  for (let attempt = 0; attempt < 20; attempt++) {
    try { runHerdr(run, session, 'workspace', 'list'); return } catch { await setTimeout(100) }
  }
  throw new Error(`Herdr session ${session} did not answer; fix: herdr session attach ${shellQuote(session)}`)
}

/** The chat folder's git paths a sandboxed chat agent is granted; `gitPathsFor` unless a test passes its own. */
export type ChatGitPaths = (cwd: string) => Promise<readonly string[]>

export const standingChatLock = (instance: string) =>
  ({ kind: 'resource', resource: `standing-chat-${instance}` }) as const

/**
 * Start the chat agent in the instance folder. A Codex or Copilot chat gets the folder's git
 * paths as `--add-dir` grants and the git settings that keep it off `.git/config`, as a task
 * row does; a folder in no repository grants nothing. Codex's grants are
 * written relative to the folder, so the line herdr types stays under 1,024 bytes.
 */
export async function startChat(
  config: InstallConfig, run: Command = command, boot: BootSession = bootSession, gitPaths: ChatGitPaths = gitPathsFor, home = homedir(), env = process.env,
): Promise<void> {
  const locks = machineLocks({ instance: config.name, root: defaultLocksRoot(env, home) })
  const claim = await locks.acquire(standingChatLock(config.name), { wait: 60_000 })
  if (claim.kind !== 'held') throw new Error('Chat start or recovery is still in progress; retry positronic start')
  try {
    const session = herdrSession(config)
    await ensureSession(session, run, boot)
    const existing = JSON.parse(runHerdr(run, session, 'agent', 'list')) as { result?: { agents?: { name: string; agent?: string; cwd?: string; interactive_ready?: boolean; agent_status?: string }[] } }
    const chatPane = namesFor(config.name).chatPane
    const agent = existing.result?.agents?.find(agent => agent.name === chatPane)
    if (agent) {
      if (agent.agent !== config.chat.harness || !agent.cwd || await realpath(agent.cwd) !== await realpath(config.folder)) throw new Error('Existing chat has a different harness or folder; fix: stop that chat before restarting this instance')
      if (!agent.interactive_ready && agent.agent_status !== 'working') throw new Error('Existing chat is blocked; fix: accept its trust/login step, then restart')
      return
    }
    await launchChat(config, run, home, gitPaths)
  } finally { await claim.lock.release() }
}

/** Launch in a live session while the caller holds the chat lock and has checked for an existing chat. */
export async function launchChat(config: InstallConfig, run: Command, home: string, gitPaths: ChatGitPaths = gitPathsFor): Promise<void> {
  const session = herdrSession(config)
  const chatPane = namesFor(config.name).chatPane
  const root = launchRoot(config, config.chat.harness, config.chat.integration)
  if (root !== undefined && rootVariables[config.chat.harness] === undefined) throw new Error(`${config.chat.harness} has no supported config-root override`)
  if (root !== undefined) await mkdir(root, { recursive: true })
  const granted = grantsGitPaths(config.chat.harness) ? await gitPaths(config.folder) : []
  if (config.chat.harness === 'agy') await recordAgyWorkspaceTrust(config.folder)
  const rootVariable = rootVariables[config.chat.harness]
  const environment = root === undefined || rootVariable === undefined ? [] : ['--env', `${rootVariable}=${root}`]
  for (const [key, value] of Object.entries(scopeEnvironment(config))) environment.push('--env', `${key}=${value}`)
  for (const [key, value] of Object.entries(gitEnvFor(config.chat.harness, granted) ?? {})) environment.push('--env', `${key}=${value}`)
  if (config.runtime) environment.push('--env', `PATH=${dirname(config.runtime)}:${process.env['PATH'] ?? ''}`)
  const settings = chatSettings(config)
  const launchArgs = config.chat.harness === 'agy'
    ? argsFor('agy', settings, config.folder, undefined, granted)
    : argsFor(config.chat.harness, settings)
  if (config.chat.harness === 'claude') await trustClaudeFolder(config.folder, home, { ...(root === undefined ? {} : { CLAUDE_CONFIG_DIR: root }) })
  const response = JSON.parse(runHerdr(run, session, 'workspace', 'create', '--cwd', config.folder, '--label', chatPane, '--no-focus', ...environment)) as { result?: { root_pane?: { pane_id?: string } } }
  const pane = response.result?.root_pane?.pane_id
  if (!pane) throw new Error('Herdr did not return a chat pane; fix: update herdr and run positronic start')
  const gitGrants = await gitGrantsFor(config.chat.harness, config.folder, granted)
  const grants = config.chat.harness === 'agy' ? [] : gitGrantArgsFor(config.chat.harness, gitGrants)
  runHerdr(run, session, 'agent', 'start', chatPane, '--kind', config.chat.harness, '--pane', pane, '--timeout', '15000',
    ...(grants.length === 0 && launchArgs.length === 0 ? [] : ['--', ...launchArgs, ...grants]))
  if (config.chat.harness === 'agy') runHerdr(run, session, 'pane', 'wait-output', pane, '--regex', AGY_READY_PATTERN, '--source', 'recent', '--timeout', '5000')
}
