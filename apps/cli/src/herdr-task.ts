import { createHash } from 'node:crypto'
import { mkdir, unlink } from 'node:fs/promises'
import { accessSync, constants, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'

import { paneId } from '@positronic/deciding'
import type { HarnessLaunch, PaneId } from '@positronic/deciding'
import { herdrCall, herdrSession, readText, recordAgyWorkspaceTrust, replaceFile, runHerdr } from '@positronic/runtime'
import type { HerdrRun, HerdrSession } from '@positronic/runtime'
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
  const owners = launchOwners(run, session, launchDir)
  const { recorded, remember, closeWorkspace } = owners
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
    observePane: (pane: PaneId, taskName?: string) => observeOwnedPane(run, session, owners, pane, taskName),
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

/** Keep a still-open pane in the log, even if Herdr later drops its agent. */
export class HerdrClosePending extends Error {
  constructor(readonly panes: readonly string[], message: string) {
    super(message)
  }
}

/** A pane that could belong to this task, but Herdr gave no proof to close it. */
export class UnconfirmedHerdrPane extends HerdrClosePending {
  constructor(panes: readonly string[], session: HerdrSession) {
    const commands = panes.map(pane => {
      const { program, args } = herdrCall(session, 'pane', 'close')
      return [program, ...args, shellQuote(pane)].join(' ')
    })
    super(panes, ['Cannot verify the task pane. Close only the pane you identify as its own.', ...commands].join('\n'))
  }
}

type AgentSession = { source?: string; kind?: string; value: string }

type Launch = {
  pane: string
  workspace: string | undefined
  session: AgentSession | null | undefined
  terminal: string | undefined
  verified: boolean
  possiblePanes: readonly string[]
}

const hasLaunchIdentity = (launch: Launch): boolean =>
  launch.terminal !== undefined || launch.session !== undefined || launch.possiblePanes.length > 0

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
  const save = async (name: string, next: Launch[]): Promise<void> => {
    const path = recordPath(name)
    const durable = next.filter(hasLaunchIdentity)
    if (path !== undefined && durable.length > 0) {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 })
      await replaceFile(path, JSON.stringify(durable))
    }
    launches.set(name, next)
  }
  const remember = async (name: string, pane: string, workspace?: unknown): Promise<void> => {
    await save(name, [...await recorded(name), readLaunch(run, session, name, pane, workspace)])
  }
  const learnSession = async (name: string, pane: PaneId): Promise<void> => {
    const pending = await recorded(name)
    const matching = pending.filter(item => item.pane === pane)
    const [launch] = matching
    if (matching.length !== 1 || launch === undefined || launch.session != null || launch.terminal === undefined) return
    const learned = sessionOnTerminal(run, session, name, launch.terminal)
    if (learned != null) await save(name, pending.map(item => item === launch ? { ...launch, session: learned } : item))
  }
  /**
   * Close what Herdr still names as task `name`'s. A workspace or pane id that now holds something
   * else is left open and counts as closed for this task; one whose owner cannot be read is left
   * open and throws, for the caller to try again.
   */
  const closeWorkspace = async (name: string, pane?: PaneId, confirmClosed?: (pane: PaneId) => void): Promise<void> => {
    const reportUnconfirmed = confirmClosed !== undefined
    if (pane !== undefined) await learnSession(name, pane)
    const pending = await recorded(name)
    const candidates = pending.filter(item => pane === undefined || item.pane === pane)
    // Even the original pane id can be reused between two starts awaiting cleanup.
    if (pending.length > 0 && candidates.length !== 1) {
      if (reportUnconfirmed && pane !== undefined) throw new UnconfirmedHerdrPane([pane], session)
      return
    }
    const launch = candidates[0]
    const target = closeOwned(run, session, name, launch, pane, reportUnconfirmed)
    if (reportUnconfirmed && target === undefined && pane !== undefined && openPanes(run, session).has(pane)) {
      throw new UnconfirmedHerdrPane([pane], session)
    }
    const remaining = pending.filter(item => item !== launch)
    const path = recordPath(name)
    const recordedIdentity = launch !== undefined && hasLaunchIdentity(launch)
    if (confirmClosed !== undefined || (path !== undefined && recordedIdentity)) {
      if (!checkClosed(run, session, target, launch, reportUnconfirmed)) return
      confirmClosed?.(paneId(target))
    }
    if (path !== undefined && recordedIdentity) {
      const saved = remaining.filter(hasLaunchIdentity)
      if (saved.length === 0) await unlink(path)
      else await replaceFile(path, JSON.stringify(saved))
    }
    if (remaining.length === 0) launches.delete(name)
    else launches.set(name, remaining)
  }
  const restoredPane = async (name: string, pane: PaneId): Promise<PaneId | undefined> => {
    const pending = await recorded(name)
    const matching = pending.filter(launch => launch.pane === pane)
    // Legacy launch replies cannot identify a different pane after a restore.
    if (!matching.some(hasLaunchIdentity)) return undefined
    try { return findRestoredPane(run, session, name, pane, matching) } catch (error) {
      if (!(error instanceof HerdrClosePending) || matching.length > 1) throw error
      const launch = matching[0]
      const possiblePanes = [...new Set([...(launch?.possiblePanes ?? []), ...error.panes])]
      if (possiblePanes.length !== launch?.possiblePanes.length) {
        const next = { pane, session: undefined, terminal: undefined, workspace: undefined, verified: false, ...launch, possiblePanes }
        await save(name, [...pending.filter(item => item !== launch), next])
      }
      throw error
    }
  }
  return { recorded, remember, learnSession, restoredPane, closeWorkspace }
}

/** Herdr can acknowledge a close while leaving a restored pane open. */
function checkClosed(
  run: HerdrRun, session: HerdrSession, target: string | undefined, launch: Launch | undefined, reportUnconfirmed: boolean,
): target is string {
  if (target === undefined) return false
  const open = openPanes(run, session)
  if (open.has(target)) {
    if (reportUnconfirmed) throw new HerdrClosePending([target], 'The expired task pane ' + target + ' is still open.')
    return false
  }
  const unresolved = launch?.possiblePanes.filter(candidate => open.has(candidate)) ?? []
  if (unresolved.length > 0) throw new UnconfirmedHerdrPane(unresolved, session)
  return true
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
    const possiblePanes = row['possiblePanes'] === undefined ? [] : row['possiblePanes']
    if (!Array.isArray(possiblePanes) || !possiblePanes.every((value): value is string => identifier(value) !== undefined)) {
      throw new Error('Invalid Herdr launch pane candidates')
    }
    const rawSession = row['session']
    // The stored representation of a legacy string session has only a value.
    const session = isObject(rawSession) && rawSession['source'] === undefined && rawSession['kind'] === undefined
      ? agentSession(identifier(rawSession['value'])) : agentSession(rawSession)
    if (pane === undefined || typeof verified !== 'boolean' ||
      (row['workspace'] !== undefined && workspace === undefined) ||
      (row['terminal'] !== undefined && terminal === undefined) ||
      (rawSession != null && session == null)) throw new Error('Invalid Herdr launch identity')
    return { pane, workspace, terminal, verified, session: rawSession === null ? null : session, possiblePanes }
  })
}

const identity = (agent: JsonObject | undefined) => ({
  session: agentSession(agent?.['agent_session']),
  terminal: identifier(agent?.['terminal_id']),
})

// The saved terminal bridges launch and session discovery. Once Herdr
// replaces that terminal we can no longer establish this link.
function sessionOnTerminal(run: HerdrRun, session: HerdrSession, name: string, terminal: string): AgentSession | null | undefined {
  let agents: readonly JsonObject[]
  try { agents = herdrList(run, session, 'agent') } catch { return undefined }
  const onTerminal = agents.filter(agent => identifier(agent['terminal_id']) === terminal)
  return onTerminal.length === 1 && agentName(onTerminal[0]) === name ? identity(onTerminal[0]).session : undefined
}

function readLaunch(
  run: HerdrRun, session: ReturnType<typeof herdrSession>, name: string, pane: string, workspace: unknown,
): Launch {
  // A failed lookup must not turn an accepted start into a failed launch.
  let agent: JsonObject | undefined
  try {
    const rows = herdrList(run, session, 'agent').filter(item => item['pane_id'] === pane)
    if (rows.length === 1 && agentName(rows[0]) === name) agent = rows[0]
  } catch { /* no proof for following a moved agent */ }
  return { pane, workspace: identifier(workspace), verified: agent !== undefined, possiblePanes: [], ...identity(agent) }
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

function labelledPanes(
  run: HerdrRun, session: HerdrSession, name: string, panes: readonly JsonObject[],
): string[] {
  if (panes.length === 0) return []
  const labelled = herdrList(run, session, 'workspace').filter(item =>
    item['label'] === name && identifier(item['workspace_id']) !== undefined)
  return panes.filter(item => labelled.some(ws => ws['workspace_id'] === item['workspace_id']))
    .flatMap(item => identifier(item['pane_id']) ?? [])
}

/** An agent row can lag the pane list after its pane disappears. */
const couldBeOpen = (agent: JsonObject, panes: readonly JsonObject[]): boolean =>
  identifier(agent['pane_id']) === undefined || panes.some(pane => pane['pane_id'] === agent['pane_id'])

/** A session can be resumed manually in an unrelated workspace. Require the task's label as well. */
function ownsUnnamedPane(
  run: HerdrRun, session: HerdrSession, name: string, agent: JsonObject, pane: JsonObject | undefined,
): boolean {
  const workspace = identifier(pane?.['workspace_id'])
  return workspace !== undefined &&
    (agent['workspace_id'] === undefined || agent['workspace_id'] === workspace) &&
    workspaceOwner(run, session, workspace, name) === 'task'
}

/** Read a moved pane only if the saved launch proves who is there. */
function findRestoredPane(
  run: HerdrRun, session: HerdrSession, name: string, pane: PaneId, pending: readonly Launch[],
): PaneId | undefined {
  const panes = herdrList(run, session, 'pane')
  const agents = herdrList(run, session, 'agent').filter(agent => couldBeOpen(agent, panes))
  const possible = agents.filter(agent => agentName(agent) === name ||
    (agentName(agent) === undefined && pending.some(launch => hasLaunchIdentity(launch) && sameRun(launch, agent, pane))))
  const [agent] = possible
  if (pending.length === 1 && agent !== undefined && possible.length === 1 && sameRun(pending[0], agent, pane)) {
    const restored = identifier(agent['pane_id'])
    const placed = panes.find(row => row['pane_id'] === restored)
    if (restored !== undefined && agents.filter(row => row['pane_id'] === restored).length === 1 &&
      (agentName(agent) === name || (pending[0]?.session != null && ownsUnnamedPane(run, session, name, agent, placed)))) {
      return paneId(restored)
    }
  }
  const candidates = new Set([
    ...possible.map(agent => identifier(agent['pane_id']) ?? String(pane)),
    ...labelledPanes(run, session, name, panes),
    ...pending.flatMap(launch => launch.possiblePanes).filter(id => panes.some(item => item['pane_id'] === id)),
  ])
  if (candidates.size > 0) {
    throw new UnconfirmedHerdrPane([...candidates], session)
  }
}

/** Return the intended pane for confirmation when a close was issued or it is already gone. */
function closeOwned(
  run: HerdrRun, session: ReturnType<typeof herdrSession>, name: string, launch?: Launch, pane?: PaneId, reportUnconfirmed = false,
): string | undefined {
  const original = launch?.pane ?? pane
  if (original === undefined) return
  const panes = herdrList(run, session, 'pane')
  const listedAgents = herdrList(run, session, 'agent')
  const agents = reportUnconfirmed ? listedAgents.filter(agent => couldBeOpen(agent, panes)) : listedAgents
  const named = agents.filter(agent => agentName(agent) === name)
  const eligible = launch?.session != null && reportUnconfirmed
    ? agents.filter(agent => agentName(agent) === undefined || agentName(agent) === name)
    : named
  const matches = eligible.filter(agent => sameRun(launch, agent, original))
  if (matches.length > 1 || (named.length > 0 && matches.length === 0)) {
    const candidates = [...new Set([...named, ...matches].map(agent => identifier(agent['pane_id']) ?? original))]
    if (reportUnconfirmed) throw new UnconfirmedHerdrPane(candidates, session)
    return
  }
  const match = matches[0]
  const target = match === undefined ? original : identifier(match['pane_id'])
  if (target === undefined) return
  const unverified = (): undefined => {
    if (reportUnconfirmed) {
      const unresolved = launch?.possiblePanes.filter(candidate => panes.some(item => item['pane_id'] === candidate)) ?? []
      throw new UnconfirmedHerdrPane(unresolved.length > 0 ? unresolved : [target], session)
    }
    return undefined
  }
  const occupants = agents.filter(agent => agent['pane_id'] === target)
  if (occupants.length > 1) return unverified()
  const occupant = occupants[0]
  const open = panes.find(item => item['pane_id'] === target)
  if (match !== undefined && agentName(match) === undefined && !ownsUnnamedPane(run, session, name, match, open)) {
    throw new UnconfirmedHerdrPane([target], session)
  }
  if (occupant && occupant !== match) {
    if (agentName(occupant) !== undefined) return unverified()
    const { session: id, terminal } = identity(occupant)
    if ((id !== undefined || terminal) && !sameRun(launch, occupant, original)) return unverified()
  }

  const workspace = launch?.workspace
  // Legacy handoff cleanup can use the workspace label, but needs the pane list to rule out sharing.
  const workspaceOnly = pane === undefined && workspace !== undefined && !occupant && launch?.session === undefined &&
    !launch?.terminal && !agents.some(agent => unplaced(agents, agent))
  if (!workspaceOnly && !open) {
    if (reportUnconfirmed && match === undefined) {
      const candidates = labelledPanes(run, session, name, panes)
      if (candidates.length > 0) throw new UnconfirmedHerdrPane(candidates, session)
    }
    return named.length === 0 ? target : undefined
  }
  const terminal = identifier(open?.['terminal_id'])
  if (terminal && terminal !== (identity(occupant).terminal ?? launch?.terminal)) return unverified()
  const listed = open?.['workspace_id']
  const occupied = occupant?.['workspace_id']
  // A named run match proves the pane. Workspace cleanup requires the pane's
  // own workspace ID, even when the agent reports the launch workspace.
  const id = !match && listed === undefined && target === original ? workspace : listed
  if (occupied !== undefined && (id !== undefined || !match) && id !== occupied) return unverified()
  if (!match && workspace !== undefined && id !== workspace) return unverified()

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
    if (reportUnconfirmed && (owner === 'gone' || owner === 'unknown')) throw new UnconfirmedHerdrPane([target], session)
    if (owner === 'gone' || owner === 'unknown') throw new Error(`cannot tell who holds pane ${target}; left it open`)
  }
  runHerdr(run, session, 'pane', 'close', target)
  return target
}

const openPanes = (run: HerdrRun, session: ReturnType<typeof herdrSession>): ReadonlySet<unknown> =>
  new Set(herdrList(run, session, 'pane').map((item) => item['pane_id']))

async function observeOwnedPane(
  run: HerdrRun, session: HerdrSession, owners: ReturnType<typeof launchOwners>, pane: PaneId, taskName?: string,
): Promise<ReturnType<typeof observeHerdrPane>> {
  if (taskName !== undefined) await owners.learnSession(taskName, pane)
  const sight = observeHerdrPane(run, session, pane, taskName)
  if (taskName === undefined || sight.kind === 'open') return sight
  const restored = await owners.restoredPane(taskName, pane)
  if (restored === undefined) return sight
  const moved = observeHerdrPane(run, session, restored, taskName)
  if (moved.kind === 'closed') throw new Error('Herdr changed panes during observation.')
  return moved
}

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
