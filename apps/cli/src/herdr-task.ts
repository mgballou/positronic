import { createHash } from 'node:crypto'
import { mkdir, unlink } from 'node:fs/promises'
import { accessSync, constants, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'

import type { HarnessLaunch, PaneId } from '@positronic/deciding'
import { herdrSession, readText, recordAgyWorkspaceTrust, replaceFile, runHerdr } from '@positronic/runtime'
import type { HerdrRun } from '@positronic/runtime'
import type { PaneSight } from '../../../packages/hosts/src/context.js'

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
export const herdrTaskRuntime = (
  config: InstallConfig, run: HerdrRun = commandRun, home = homedir(), launchDir?: string,
) => {
  const session = herdrSession(config)
  const { recorded, remember, closeWorkspace } = launchOwners(run, session, launchDir)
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
        if ((await recorded(request.name)).length === 0) await remember(request.name, pane)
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
        // Persist ownership before the daemon records the task as started.
        await remember(request.name, pane, workspace)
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
    closeWorkspace,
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
    ): Promise<PaneSight> =>
      observeHerdrPane(run, session, pane, taskName),
    /** Every pane herdr holds, from one call. */
    openPanes: (): ReadonlySet<unknown> => openPanes(run, session),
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

type AgentSession = { source?: string; kind?: string; value: string }

type Launch = {
  pane: string
  workspace: string | undefined
  session: AgentSession | null | undefined
  terminal: string | undefined
  verified: boolean
}

const hasLaunchIdentity = (launch: Launch): boolean =>
  launch.terminal !== undefined || launch.session !== undefined

/** Track launches in this process and retain stable identities for a daemon restart. */
function launchOwners(run: HerdrRun, session: ReturnType<typeof herdrSession>, launchDir?: string) {
  const launches = new Map<string, Launch[]>()
  const recordPath = (name: string): string | undefined => launchDir === undefined ? undefined
    : join(launchDir, `${createHash('sha256').update(name).digest('hex')}.json`)
  const recorded = async (name: string): Promise<Launch[]> => {
    const cached = launches.get(name)
    const path = recordPath(name)
    if (cached !== undefined || path === undefined) return cached ?? []
    const text = await readText(path)
    return text === null ? [] : parseLaunches(text)
  }
  const remember = async (name: string, pane: string, workspace?: unknown): Promise<void> => {
    const launch = readLaunch(run, session, name, pane, workspace)
    const path = recordPath(name)
    const pending = path === undefined ? launches.get(name) ?? [] : await recorded(name)
    const next = [...pending, launch]
    // Legacy replies have no stable identity to restore. Retain their
    // existing pane-based cleanup after a restart.
    if (path !== undefined && hasLaunchIdentity(launch)) {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 })
      await replaceFile(path, JSON.stringify(next.filter(hasLaunchIdentity)))
    }
    launches.set(name, next)
  }
  /**
   * Close what Herdr still names as task `name`'s. A workspace or pane id that now holds something
   * else is left open and counts as closed for this task; one whose owner cannot be read is left
   * open and throws, for the caller to try again.
   */
  const closeWorkspace = async (name: string, pane?: PaneId): Promise<void> => {
    const pending = await recorded(name)
    const candidates = pending.filter(item => pane === undefined || item.pane === pane)
    // Even the original pane id can be reused between two starts awaiting cleanup.
    if (pending.length > 0 && candidates.length !== 1) return
    const launch = candidates[0]
    const target = closeOwned(run, session, name, launch, pane)
    const remaining = pending.filter(item => item !== launch)
    const path = recordPath(name)
    if (path !== undefined && launch !== undefined && hasLaunchIdentity(launch)) {
      // Herdr may accept a close while leaving the pane open. Keep the proof
      // available for the next attempt, including after another restart.
      if (target === undefined || herdrList(run, session, 'pane').some(item => item['pane_id'] === target)) return
      const saved = remaining.filter(hasLaunchIdentity)
      if (saved.length === 0) await unlink(path)
      else await replaceFile(path, JSON.stringify(saved))
    }
    if (remaining.length === 0) launches.delete(name)
    else launches.set(name, remaining)
  }
  return { recorded, remember, closeWorkspace }
}

const identifier = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value : undefined

// An incomplete session (null) cannot prove ownership, even on the same terminal.
// Only an absent session (undefined) permits a terminal-only comparison.
function agentSession(raw: unknown): AgentSession | null | undefined {
  if (raw == null) return undefined
  if (typeof raw === 'string' && identifier(raw)) return { value: raw }
  if (!isObject(raw)) return null
  const source = identifier(raw['source'])
  const kind = identifier(raw['kind'])
  const value = identifier(raw['value'])
  return source && kind && value ? { source, kind, value } : null
}

function parseLaunches(text: string): Launch[] {
  const rows: unknown = JSON.parse(text)
  if (!Array.isArray(rows)) throw new Error('Invalid Herdr launch record')
  return rows.map((row: unknown) => {
    if (!isObject(row)) throw new Error('Invalid Herdr launch identity')
    const pane = identifier(row['pane'])
    const workspace = identifier(row['workspace'])
    const terminal = identifier(row['terminal'])
    const verified = row['verified']
    const rawSession = row['session']
    // The stored representation of a legacy string session has only a value.
    const session = isObject(rawSession) && rawSession['source'] === undefined && rawSession['kind'] === undefined
      ? agentSession(identifier(rawSession['value'])) : agentSession(rawSession)
    if (pane === undefined || typeof verified !== 'boolean' ||
      (row['workspace'] !== undefined && workspace === undefined) ||
      (row['terminal'] !== undefined && terminal === undefined) ||
      (rawSession != null && session == null)) throw new Error('Invalid Herdr launch identity')
    return { pane, workspace, terminal, verified, session: rawSession === null ? null : session }
  })
}

const identity = (agent: JsonObject | undefined) => ({
  session: agentSession(agent?.['agent_session']),
  terminal: identifier(agent?.['terminal_id']),
})

function readLaunch(
  run: HerdrRun, session: ReturnType<typeof herdrSession>, name: string, pane: string, workspace: unknown,
): Launch {
  // A failed lookup must not turn an accepted start into a failed launch.
  let agent: JsonObject | undefined
  try {
    const rows = herdrList(run, session, 'agent').filter(item => item['pane_id'] === pane)
    if (rows.length === 1 && agentName(rows[0]) === name) agent = rows[0]
  } catch { /* no proof for following a moved agent */ }
  return { pane, workspace: identifier(workspace), verified: agent !== undefined, ...identity(agent) }
}

/** A restore can mint a new terminal for the same agent session. */
function sameRun(launch: Launch | undefined, agent: JsonObject, original: string): boolean {
  const current = identity(agent)
  const saved = launch?.session
  if (saved === null || current.session === null) return false
  if (saved !== undefined) {
    return saved.value === current.session?.value && saved.source === current.session.source && saved.kind === current.session.kind
  }
  if (launch?.terminal !== undefined) return current.terminal === launch.terminal
  // Older Herdr replies carry neither field. Never follow a name to another pane.
  return launch?.verified !== false && agent['pane_id'] === original &&
    current.session === undefined && current.terminal === undefined
}

/** Whether Herdr puts a row's pane in no workspace: neither its pane row nor its agent row names one. */
const unplaced = (rows: readonly JsonObject[], row: JsonObject): boolean =>
  !rows.some(other => other['pane_id'] === row['pane_id'] && identifier(other['workspace_id']) !== undefined)

/** Return the intended pane for confirmation when a close was issued or it is already gone. */
function closeOwned(
  run: HerdrRun, session: ReturnType<typeof herdrSession>, name: string, launch?: Launch, pane?: PaneId,
): string | undefined {
  const original = launch?.pane ?? pane
  if (original === undefined) return
  const agents = herdrList(run, session, 'agent')
  const named = agents.filter(agent => agentName(agent) === name)
  const matches = named.filter(agent => sameRun(launch, agent, original))
  if (matches.length > 1 || (named.length > 0 && matches.length === 0)) return
  const match = matches[0]
  const target = match === undefined ? original : identifier(match['pane_id'])
  if (target === undefined) return
  const occupants = agents.filter(agent => agent['pane_id'] === target)
  if (occupants.length > 1) return
  const occupant = occupants[0]
  if (occupant && occupant !== match) {
    if (agentName(occupant) !== undefined) return
    const { session: id, terminal } = identity(occupant)
    if ((id !== undefined || terminal) && !sameRun(launch, occupant, original)) return
  }

  const workspace = launch?.workspace
  // Legacy handoff cleanup can use the workspace label, but needs the pane list to rule out sharing.
  const workspaceOnly = pane === undefined && workspace !== undefined && !occupant && launch?.session === undefined &&
    !launch?.terminal && !agents.some(agent => unplaced(agents, agent))
  const panes = herdrList(run, session, 'pane')
  const open = panes.find(item => item['pane_id'] === target)
  if (!workspaceOnly && !open) return named.length === 0 ? target : undefined
  const terminal = identifier(open?.['terminal_id'])
  if (terminal && terminal !== (identity(occupant).terminal ?? launch?.terminal)) return
  const listed = open?.['workspace_id']
  const occupied = occupant?.['workspace_id']
  // A named run match proves the pane. Workspace cleanup requires the pane's
  // own workspace ID, even when the agent reports the launch workspace.
  const id = !match && listed === undefined && target === original ? workspace : listed
  if (occupied !== undefined && (id !== undefined || !match) && id !== occupied) return
  if (!match && workspace !== undefined && id !== workspace) return

  const originalPair = workspace !== undefined && id === workspace && target === original
  // A pane in no workspace Herdr names may be in this one, so it counts as sharing it.
  const rows = [...agents, ...panes]
  const shared = rows.some(item => item['pane_id'] !== target && (item['workspace_id'] === id || unplaced(rows, item)))
  const owner = !match || (originalPair && !shared) ? workspaceOwner(run, session, id, name) : undefined
  if (originalPair && !shared) {
    if (owner === 'task') {
      runHerdr(run, session, 'workspace', 'close', workspace)
      return target
    }
    if (owner === 'unknown' && pane === undefined) throw new Error(`cannot tell who holds workspace ${workspace}; left it open`)
  }
  if (workspaceOnly) return
  if (!match) {
    // A rename alone does not break the exact launch workspace and pane pair.
    if (owner === 'other' && (!originalPair || listed === undefined)) return
    if (owner === 'gone' || owner === 'unknown') throw new Error(`cannot tell who holds pane ${target}; left it open`)
  }
  runHerdr(run, session, 'pane', 'close', target)
  return target
}

const openPanes = (run: HerdrRun, session: ReturnType<typeof herdrSession>): ReadonlySet<unknown> =>
  new Set(herdrList(run, session, 'pane').map((item) => item['pane_id']))

function observeHerdrPane(
  run: HerdrRun,
  session: ReturnType<typeof herdrSession>,
  pane: PaneId,
  taskName?: string,
): PaneSight {
  if (!openPanes(run, session).has(String(pane))) return { kind: 'closed' }
  const status = taskName === undefined ? undefined : readAgentStatus(run, session, taskName, pane)
  const read = () => paneText(runHerdr(run, session, 'pane', 'read', String(pane), '--source', 'recent', '--lines', '80', '--format', 'text'))
  if (status === 'blocked') {
    // A failed screen read can hide the command, but Herdr already confirmed the wait.
    const screen = readScreen(run, session, pane) ?? ''
    return { kind: 'open', screen, working: false, blocked: { command: blockedCommand(screen) } }
  }
  if (status === undefined) return { kind: 'open', screen: read() }
  const working = status === 'working'
  try {
    return { kind: 'open', screen: read(), working }
  } catch (error) {
    return { kind: 'open', screen: '', working, screenFault: error instanceof Error ? error.message : String(error) }
  }
}

/** Capture an explicit command in the most recent permission dialog, without guessing from shell history. */
function blockedCommand(screen: string): string | null {
  const lines = screen.split(/\r?\n/).map(line => line.trim().replace(/^[│┃]|[│┃]$/g, '').trim())
  const header = lines.findLastIndex(line =>
    /^(?:Would you like to run the following command\?|Bash command|Permission required)$/i.test(line))
  if (header === -1) return null
  const next = lines.slice(header + 1).find(line => line !== '')
  const heading = lines[header]
  const command = heading === 'Bash command' ? next :
    next?.match(/^(?:\$\s+|Command:\s*)(.+)$/i)?.[1]
  return command?.trim().slice(0, 500) || null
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

function readAgentStatus(run: HerdrRun, session: ReturnType<typeof herdrSession>, name: string, pane: PaneId) {
  try {
    const response = parseJson(runHerdr(run, session, 'agent', 'get', name))
    const agent = getPath(response, ['result', 'agent'])
    if (!isObject(agent) || (agent['pane_id'] !== undefined && agent['pane_id'] !== String(pane))) return
    const status = agent['agent_status']
    if (status === 'blocked' || status === 'working' || status === 'idle' || status === 'done') return status
  } catch {
    return undefined
  }
}

async function probeHerdr(run: HerdrRun, session: ReturnType<typeof herdrSession>): Promise<void> {
  herdrList(run, session, 'agent')
}
