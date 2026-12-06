import { realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname } from 'node:path'
import { argsFor } from '@positronic/deciding'
import { herdrSession, runHerdr } from '@positronic/runtime'
import type { HerdrRun } from '@positronic/runtime'
import { namesFor } from '../../../packages/deciding/src/names.js'
import type { InstallConfig } from './install-config.js'
import { runSettings } from './install-config.js'
import { command } from './command.js'
import { scopeEnvironment } from './instance-scope.js'
import { trustClaudeFolder } from './trust.js'

type Obj = Record<string, unknown>
const object = (value: unknown): Obj | null => typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Obj : null
const valueAt = (value: unknown, ...keys: string[]): unknown => keys.reduce<unknown>((part, key) => object(part)?.[key], value)
const arrayAt = (value: unknown, ...keys: string[]): unknown[] => {
  const valueFound = valueAt(value, ...keys)
  return Array.isArray(valueFound) ? valueFound : []
}
const commandRun: HerdrRun = (program, args) => command(program, args)
const samePath = async (left: string, right: string): Promise<boolean> =>
  (await realpath(left).catch(() => left)) === (await realpath(right).catch(() => right))

/** Start the standing run agent, adopting its unnamed pane after a Herdr restart. */
export async function startRunPane(
  config: InstallConfig,
  run: HerdrRun = commandRun,
  home = homedir(),
  trust: typeof trustClaudeFolder = trustClaudeFolder,
): Promise<void> {
  const session = herdrSession(config)
  const name = namesFor(config.name).runPane
  let agents: unknown
  try { agents = JSON.parse(runHerdr(run, session, 'agent', 'list')) } catch { agents = null }
  const named = arrayAt(agents, 'result', 'agents').find(agent => object(agent)?.['name'] === name)
  if (named !== undefined) {
    const cwd = object(named)?.['cwd']
    const kind = object(named)?.['agent']
    if (kind !== 'claude' || typeof cwd !== 'string' || !(await samePath(cwd, config.folder))) {
      throw new Error(`Existing run pane ${name} has a different harness or folder; stop it before restarting this instance`)
    }
    return
  }

  await trust(config.folder, home, process.env)
  const listed = JSON.parse(runHerdr(run, session, 'workspace', 'list')) as unknown
  const workspaces = arrayAt(listed, 'result', 'workspaces')
  const workspace = workspaces.find(item => object(item)?.['label'] === name)
  let workspaceId: string | undefined
  let paneId: string | undefined
  if (workspace !== undefined) {
    const id = object(workspace)?.['workspace_id'] ?? object(workspace)?.['id']
    if (typeof id !== 'string') throw new Error(`Herdr workspace ${name} has no id`)
    workspaceId = id
    const paneList = JSON.parse(runHerdr(run, session, 'pane', 'list', '--workspace', id)) as unknown
    const panes = arrayAt(paneList, 'result', 'panes')
    const candidates: string[] = []
    for (const paneEntry of panes) {
      const fields = object(paneEntry)
      const unnamed = object(fields?.['unnamed_agent']) ?? object(fields?.['unnamedAgent'])
      const paneKind = unnamed?.['kind'] ?? fields?.['agent_kind']
      const cwd = unnamed?.['cwd'] ?? fields?.['cwd']
      const pane = fields?.['pane_id'] ?? fields?.['id']
      if (paneKind === 'claude' && typeof cwd === 'string' && typeof pane === 'string' && await samePath(cwd, config.folder)) candidates.push(pane)
    }
    if (candidates.length > 1) throw new Error(`Several unnamed Claude panes could be ${name}; none was adopted`)
    if (candidates.length === 1) {
      paneId = candidates[0]
      runHerdr(run, session, 'agent', 'rename', paneId!, name)
      return
    }
  } else {
    const environment = Object.entries({
      ...scopeEnvironment(config),
      ...(process.env['CLAUDE_CONFIG_DIR'] === undefined ? {} : { CLAUDE_CONFIG_DIR: process.env['CLAUDE_CONFIG_DIR'] }),
      ...(config.runtime === undefined ? {} : { PATH: `${dirname(config.runtime)}:${process.env['PATH'] ?? ''}` }),
    })
      .flatMap(([key, value]) => ['--env', `${key}=${value}`])
    const created = JSON.parse(runHerdr(run, session, 'workspace', 'create', '--cwd', config.folder, '--label', name, '--no-focus', ...environment)) as unknown
    const id = valueAt(created, 'result', 'workspace', 'workspace_id') ?? valueAt(created, 'result', 'workspace_id')
    const pane = valueAt(created, 'result', 'root_pane', 'pane_id')
    if (typeof id === 'string') workspaceId = id
    if (typeof pane === 'string') paneId = pane
  }
  if (paneId === undefined) throw new Error(`Herdr did not return a run pane for ${name}`)
  const settings = runSettings(config)
  const args = argsFor('claude', settings)
  try {
    runHerdr(run, session, 'agent', 'start', name, '--kind', 'claude', '--pane', paneId, '--timeout', '30000', ...(args.length === 0 ? [] : ['--', ...args]))
  } catch (error) {
    if (workspaceId !== undefined) {
      try { runHerdr(run, session, 'workspace', 'close', workspaceId) } catch { /* preserve the launch failure */ }
    }
    throw error
  }
}
