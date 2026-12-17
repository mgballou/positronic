import { accessSync, constants, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'

import type { HarnessLaunch, PaneId } from '@positronic/deciding'
import { herdrSession, readText, recordAgyWorkspaceTrust, runHerdr } from '@positronic/runtime'
import type { HerdrRun } from '@positronic/runtime'

import { PANE_AGENT_HOLD, allowlistWhy, claudeTrustWhy, launchArgsWhy, namesPaneAgent } from '../../../packages/deciding/src/pane-agent.js'

import { command } from './command.js'
import { scopeEnvironment } from './instance-scope.js'
import type { InstallConfig } from './install-config.js'
import { trustClaudeFolder } from './trust.js'

/**
 * What agy prints once it is ready for a prompt, as a herdr `--regex` (Rust syntax). agy 1.5
 * prints `Auto mode: edits & safe commands auto-approved`; the earlier literal `auto mode on`
 * never appeared, so every agy start timed out and closed its pane.
 */
export const AGY_READY_PATTERN = '(?i)auto mode'

type JsonObject = Readonly<Record<string, unknown>>
const isObject = (value: unknown): value is JsonObject => typeof value === 'object' && value !== null && !Array.isArray(value)
const commandRun: HerdrRun = (program, args) => command(program, args)

const parseJson = (text: string): JsonObject => {
  const value: unknown = JSON.parse(text)
  if (!isObject(value)) throw new Error('Herdr returned a non-object response')
  return value
}

const getPath = (value: JsonObject, path: readonly string[]): unknown => path.reduce<unknown>(
  (current, key) => isObject(current) ? current[key] : undefined,
  value,
)

const agentKind = (request: HarnessLaunch): string => {
  switch (request.harness) {
    case 'claude-code': return 'claude'
    case 'codex': return 'codex'
    case 'cursor': return 'cursor'
    case 'copilot': return 'copilot'
    case 'opencode': return 'opencode'
    case 'pi': return 'pi'
    case 'agy': return 'agy'
  }
}

const shellQuote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`

/**
 * **Resolve and check each file a pane will source, before any workspace exists.**
 * A relative path resolves against the task's cwd. A missing, non-regular or
 * unreadable file refuses the start and names the path.
 *
 * Never print, log or throw an env file's contents. This is the one place that
 * touches a path, and it only asks the system whether the path can be read:
 * no byte of the file is read, and no message below carries more than the path.
 */
const checkedSourceFiles = (request: HarnessLaunch): readonly string[] =>
  (request.sourceFiles ?? []).map((file) => {
    const path = resolve(request.cwd, file)
    if (/[\u0000-\u001f\u007f]/.test(path)) throw new Error(`Source file path has a control character: ${JSON.stringify(path)}`)
    try {
      if (!statSync(path).isFile()) throw new Error('not a regular file')
      accessSync(path, constants.R_OK)
    } catch (error) {
      const reason = error instanceof Error && 'code' in error ? String(error.code) : 'not a regular file'
      throw new Error(`Cannot start ${request.name ?? 'task'}: source file ${path} is missing or unreadable (${reason})`)
    }
    return path
  })

/** Read a file a pane will load, as text; `null` when it is missing or cannot be read. */
const readLoaded = async (path: string): Promise<string | null> => {
  try { return await readText(path) } catch { return null }
}

/**
 * **FM-PM-04 at the launch: a Claude pane whose pool names a mode or an
 * allowlist starts only if it will load them.** Checked on the argv herdr is
 * about to run, the allowlist file it points at, and the trust entry the login
 * holds for the cwd once `trustClaudeFolder` has recorded it. Any miss refuses
 * the start before a workspace exists, with a `pane-agent:` reason that names
 * the path and never a file's contents. A pool that names neither is not
 * checked, so its panes start as before.
 */
async function checkPaneAgent(
  request: HarnessLaunch, home: string, env: Readonly<Record<string, string | undefined>>,
): Promise<void> {
  const agent = request.poolAgent
  if (!namesPaneAgent(agent)) return
  const login = join(env['CLAUDE_CONFIG_DIR'] || home, '.claude.json')
  const why = launchArgsWhy(request.args, agent) ??
    (agent.settings === undefined ? null : allowlistWhy(agent.settings, await readLoaded(agent.settings))) ??
    claudeTrustWhy(request.cwd, login, await readLoaded(login))
  if (why !== null) {
    throw Object.assign(new Error(`${PANE_AGENT_HOLD}: cannot start ${request.name ?? 'task'}: ${why}`), { code: 'EPANEAGENT' })
  }
}

/** Shared workspace launch, prompt, and pane I/O used by CLI handoffs and daemon tasks. */
export const herdrTaskRuntime = (config: InstallConfig, run: HerdrRun = commandRun, home = homedir()) => {
  const session = herdrSession(config)
  const workspaces = new Map<string, string>()
  const hasAgent = (name: string): boolean => herdrList(run, session, 'agent').some((agent) => agent['name'] === name)
  return {
    probe: () => probeHerdr(run, session),
    hasAgent,
    paneOf: (name: string): string | null => agentPane(run, session, name),
    launch: async (request: HarnessLaunch): Promise<{ runner: string }> => {
      if (request.name === undefined) throw new Error('Task launch is missing its stable agent name')
      // `task.starting` is durable before this call. If the daemon lost the
      // `task.started` append after Herdr accepted the launch, recover that
      // named agent instead of creating a second workspace and pane.
      if ((request.attempt ?? 1) > 1 && hasAgent(request.name)) {
        const detail = parseJson(runHerdr(run, session, 'agent', 'get', request.name))
        const pane = getPath(detail, ['result', 'agent', 'pane_id'])
        if (typeof pane !== 'string' || pane.length === 0) throw new Error(`Herdr found ${request.name} but returned no pane id`)
        return { runner: pane }
      }
      const sourceFiles = checkedSourceFiles(request)
      if (request.harness === 'agy') await recordAgyWorkspaceTrust(request.cwd, process.env['HOME'])
      const workspaceEnv = {
        ...scopeEnvironment(config),
        ...request.env,
        ...(config.runtime === undefined ? {} : { PATH: `${dirname(config.runtime)}:${process.env['PATH'] ?? ''}` }),
      }
      if (request.harness === 'claude-code') await trustClaudeFolder(request.cwd, home, workspaceEnv)
      if (request.harness === 'claude-code') await checkPaneAgent(request, home, workspaceEnv)
      const environment = Object.entries(workspaceEnv).flatMap(([key, value]) => ['--env', `${key}=${value}`])
      const created = parseJson(runHerdr(run, session,
        'workspace', 'create', '--cwd', request.cwd, '--label', request.name, '--no-focus', ...environment))
      const workspace = getPath(created, ['result', 'workspace', 'workspace_id']) ?? getPath(created, ['result', 'workspace_id'])
      const pane = getPath(created, ['result', 'root_pane', 'pane_id'])
      try {
        if (typeof pane !== 'string' || pane.length === 0) throw new Error('Herdr did not return a root pane for the task workspace')
        sourceInPane(run, session, request, pane, sourceFiles)
        runHerdr(run, session, 'agent', 'start', request.name, '--kind', agentKind(request), '--pane', pane,
          '--timeout', '30000', ...(request.args.length === 0 ? [] : ['--', ...request.args]))
        if (request.harness === 'agy') {
          runHerdr(run, session, 'pane', 'wait-output', pane, '--regex', AGY_READY_PATTERN, '--source', 'recent', '--timeout', '5000')
        }
        if (typeof workspace === 'string') workspaces.set(request.name, workspace)
        return { runner: pane }
      } catch (error) {
        throw failedLaunch(run, session, workspace, pane, error)
      }
    },
    sendPrompt: async (name: string, prompt: string): Promise<void> => {
      runHerdr(run, session, 'agent', 'prompt', name, prompt)
    },
    /** Press keys in a task's pane, in order: the screen reader's answer to a dialog (FM-PM-03). */
    sendKeys: async (name: string, keys: readonly string[]): Promise<void> => { if (keys.length > 0) runHerdr(run, session, 'agent', 'send-keys', name, ...keys) },
    /**
     * Close what Herdr still names as task `name`'s. A workspace or pane id that now holds something
     * else is left open and counts as closed for this task; one whose owner cannot be read is left
     * open and throws, for the caller to try again.
     */
    closeWorkspace: async (name: string, pane?: PaneId): Promise<void> => {
      const workspace = workspaces.get(name)
      if (workspace !== undefined) {
        const owner = wholeWorkspaceOwner(run, session, workspace, name)
        if (owner === 'task') {
          runHerdr(run, session, 'workspace', 'close', workspace)
          workspaces.delete(name)
          return
        }
        if (owner === 'unknown' && pane === undefined) throw new Error(`cannot tell who holds workspace ${workspace}; left it open`)
      }
      // No workspace of the task's to close whole (a restart, a restore, a rename): the pane decides.
      if (pane !== undefined) closePaneIfOwned(run, session, pane, name)
      workspaces.delete(name)
    },
    stopTurn: async (name: string): Promise<void> => {
      const response = parseJson(runHerdr(run, session, 'agent', 'get', name))
      const status = getPath(response, ['result', 'agent', 'agent_status'])
      if (status === 'working') {
        runHerdr(run, session, 'agent', 'send-keys', name, 'ctrl+c')
        return
      }
      if (status === 'blocked') throw new Error(`Cannot stop ${name}; Herdr reports the agent is blocked`)
      if (status === 'idle' || status === 'done') return
      throw new Error(`Cannot stop ${name}; Herdr reported ${String(status)} agent status`)
    },
    observePane: async (
      pane: PaneId,
      taskName?: string,
    ): Promise<{ kind: 'closed' } | { kind: 'open'; screen: string; working?: boolean }> =>
      observeHerdrPane(run, session, pane, taskName),
  }
}

class SourceFileFault extends Error {}

/**
 * Close the half-built workspace and return the fault to throw. A refusal to
 * source keeps no screen: a shell that failed on a line of the file may have
 * echoed that line, and an env file's contents never leave the pane. Any other
 * fault keeps the pane screen read before the workspace closes.
 */
function failedLaunch(
  run: HerdrRun, session: ReturnType<typeof herdrSession>, workspace: unknown, pane: unknown, error: unknown,
): Error {
  const screen = !(error instanceof SourceFileFault) && typeof pane === 'string' && pane.length > 0
    ? readScreen(run, session, pane) : null
  if (typeof workspace === 'string') {
    try { runHerdr(run, session, 'workspace', 'close', workspace) } catch { /* preserve the launch fault */ }
  }
  return Object.assign(error instanceof Error ? error : new Error(String(error)), { screen })
}

/**
 * Source each file in the root pane, one at a time, and wait for the shell to say
 * it finished. `agent start` needs the pane back at its prompt, and a file that
 * fails to source must stop the start. The marker is built from `%s` so the
 * typed command line does not itself match what `wait-output` looks for.
 * `set -a` exports what the file assigns; the harness started next inherits it.
 */
function sourceInPane(
  run: HerdrRun, session: ReturnType<typeof herdrSession>, request: HarnessLaunch, pane: string, files: readonly string[],
): void {
  files.forEach((path, index) => {
    const done = `positronic-sourced-${String(index)}-ok`
    try {
      runHerdr(run, session, 'pane', 'run', pane,
        `set -a; . ${shellQuote(path)} && set +a && printf 'positronic-sourced-%s-%s\\n' ${String(index)} ok`)
      runHerdr(run, session, 'pane', 'wait-output', pane, '--match', done, '--source', 'recent', '--timeout', '30000')
    } catch {
      throw new SourceFileFault(`Cannot start ${request.name ?? 'task'}: the pane did not source ${path}`)
    }
  })
}

/** Herdr answers a pane read as JSON with `text` or `output`, or as the bare text. */
function paneText(raw: string): string {
  try {
    const response = parseJson(raw)
    const output = getPath(response, ['result', 'text']) ?? getPath(response, ['result', 'output'])
    return typeof output === 'string' ? output : raw
  } catch {
    return raw
  }
}

function readScreen(run: HerdrRun, session: ReturnType<typeof herdrSession>, pane: string): string | null {
  try {
    return paneText(runHerdr(run, session, 'pane', 'read', pane, '--source', 'recent', '--lines', '80', '--format', 'text'))
  } catch {
    return null
  }
}

function herdrList(
  run: HerdrRun, session: ReturnType<typeof herdrSession>, area: 'agent' | 'pane' | 'workspace',
): readonly JsonObject[] {
  const items = getPath(parseJson(runHerdr(run, session, area, 'list')), ['result', `${area}s`])
  if (!Array.isArray(items)) throw new Error(`Herdr ${area} list did not contain ${area}s`)
  return items.filter(isObject)
}

/**
 * Who holds a workspace or pane id now. An id outlives what it named: after a Herdr restore it can
 * hold another task. `gone` is a workspace Herdr does not list.
 */
type Owner = 'task' | 'other' | 'gone' | 'unknown'

const agentName = (agent: JsonObject | undefined): string | undefined => {
  const name = agent?.['name']
  return typeof name === 'string' && name.length > 0 ? name : undefined
}

/** By the label `launch` gave the workspace, which Herdr keeps when it has dropped the agent's name. */
function workspaceOwner(run: HerdrRun, session: ReturnType<typeof herdrSession>, id: unknown, name: string): Owner {
  const workspace = herdrList(run, session, 'workspace').find((item) => item['workspace_id'] === id)
  if (typeof id !== 'string') return 'unknown'
  if (workspace === undefined) return 'gone'
  const label = workspace['label']
  if (typeof label !== 'string' || label.length === 0) return 'unknown'
  return label === name ? 'task' : 'other'
}

/** As `workspaceOwner`, and `other` when another named agent is inside: closing it would end that one too. */
function wholeWorkspaceOwner(run: HerdrRun, session: ReturnType<typeof herdrSession>, id: string, name: string): Owner {
  const owner = workspaceOwner(run, session, id, name)
  if (owner !== 'task') return owner
  const shared = herdrList(run, session, 'agent')
    .some((agent) => agent['workspace_id'] === id && (agentName(agent) ?? name) !== name)
  return shared ? 'other' : 'task'
}

/** The pane's agent name decides where it has one, else its workspace's label. */
function closePaneIfOwned(run: HerdrRun, session: ReturnType<typeof herdrSession>, pane: PaneId, name: string): void {
  const open = herdrList(run, session, 'pane').find((item) => item['pane_id'] === String(pane))
  if (open === undefined) return
  const held = agentName(herdrList(run, session, 'agent').find((agent) => agent['pane_id'] === String(pane)))
  const owner: Owner = held === undefined
    ? workspaceOwner(run, session, open['workspace_id'], name)
    : held === name ? 'task' : 'other'
  if (owner === 'other') return
  // A listed pane in an unlisted workspace contradicts itself, so it is read again.
  if (owner !== 'task') throw new Error(`cannot tell who holds pane ${String(pane)}; left it open`)
  runHerdr(run, session, 'pane', 'close', String(pane))
}

function observeHerdrPane(
  run: HerdrRun,
  session: ReturnType<typeof herdrSession>,
  pane: PaneId,
  taskName?: string,
): { kind: 'closed' } | { kind: 'open'; screen: string; working?: boolean } {
  if (!herdrList(run, session, 'pane').some((item) => item['pane_id'] === String(pane))) return { kind: 'closed' }
  const screen = paneText(runHerdr(run, session, 'pane', 'read', String(pane), '--source', 'recent', '--lines', '80', '--format', 'text'))
  if (taskName === undefined) return { kind: 'open', screen }
  return { kind: 'open', screen, working: readAgentWorking(run, session, taskName) }
}

/** The pane a named agent runs in, or `null` when herdr names none or cannot be asked. */
function agentPane(run: HerdrRun, session: ReturnType<typeof herdrSession>, name: string): string | null {
  try {
    const pane = getPath(parseJson(runHerdr(run, session, 'agent', 'get', name)), ['result', 'agent', 'pane_id'])
    return typeof pane === 'string' && pane.length > 0 ? pane : null
  } catch {
    return null
  }
}

function readAgentWorking(run: HerdrRun, session: ReturnType<typeof herdrSession>, name: string): boolean {
  try {
    const response = parseJson(runHerdr(run, session, 'agent', 'get', name))
    return getPath(response, ['result', 'agent', 'agent_status']) === 'working'
  } catch {
    return false
  }
}

async function probeHerdr(run: HerdrRun, session: ReturnType<typeof herdrSession>): Promise<void> {
  herdrList(run, session, 'agent')
}
