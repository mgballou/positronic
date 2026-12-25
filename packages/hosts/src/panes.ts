import { herdrSession, herdrVersionCall, runHerdr } from '@positronic/runtime'

import type { HostConfig } from './config.js'
import { HostCommandFailed, quote } from './transport.js'
import type { Shell } from './transport.js'

export type PaneControl = {
  readonly hasAgent: (name: string) => boolean
  readonly sendPrompt: (name: string, prompt: string) => Promise<void>
  readonly sendKeys: (name: string, keys: readonly string[]) => Promise<void>
  readonly stopTurn: (name: string) => Promise<void>
  /** Close the agent's pane; `pane` is null when the start never answered with one. */
  readonly close: (name: string, pane: string | null) => Promise<void>
  readonly observe: (pane: string, name?: string) => Promise<{ kind: 'closed' } | { kind: 'open'; screen: string; working?: boolean }>
}

/** What this machine's herdr runtime offers, run against another host through `run`. */
export type HerdrPanes = {
  readonly hasAgent: PaneControl['hasAgent']
  readonly sendPrompt: PaneControl['sendPrompt']
  readonly sendKeys: PaneControl['sendKeys']
  readonly stopTurn: PaneControl['stopTurn']
  readonly closeWorkspace: (name: string, pane?: never) => Promise<void>
  readonly observePane: (pane: never, name?: string) => ReturnType<PaneControl['observe']>
}

export type Multiplexer = 'agent-server' | 'tmux'

export type AgentStart = {
  readonly name: string
  readonly cwd: string
  readonly kind: 'claude' | 'codex'
  readonly args: readonly string[]
  readonly env: Readonly<Record<string, string>>
}

/** Run a program on the host, each argument quoted so it arrives as written. */
export const runOn = (shell: Shell, host: HostConfig) => (program: string, args: string[]): string =>
  shell(host, [program, ...args].map(quote).join(' '), 60_000)

export const herdrProgram = (): string => herdrVersionCall().program

/**
 * Which pane control the host has: herdr when its server answers for this
 * instance's session, else tmux. An unreachable host throws, so it is never
 * mistaken for a host with neither.
 */
export function probeMultiplexer(shell: Shell, host: HostConfig, session: string): Multiplexer {
  try {
    runHerdr(runOn(shell, host), herdrSession({ session }), 'agent', 'list')
    return 'agent-server'
  } catch (error) {
    if (!(error instanceof HostCommandFailed)) throw error
  }
  try {
    shell(host, 'command -v tmux >/dev/null')
    return 'tmux'
  } catch (error) {
    if (!(error instanceof HostCommandFailed)) throw error
    throw new HostCommandFailed(`host ${host.name} has no running herdr server for session ${session} and no tmux`)
  }
}

const field = (value: unknown, ...path: string[]): unknown => path.reduce<unknown>(
  (at, key) => (at !== null && typeof at === 'object' ? (at as Record<string, unknown>)[key] : undefined), value)

/** Start one agent in its own herdr workspace on the host; an agent already there under the name is kept. */
export function startInHerdr(shell: Shell, host: HostConfig, session: string, start: AgentStart): string {
  const run = runOn(shell, host)
  const bound = herdrSession({ session })
  const listed = field(JSON.parse(runHerdr(run, bound, 'agent', 'list')), 'result', 'agents')
  if (Array.isArray(listed) && listed.some((agent) => field(agent, 'name') === start.name)) {
    const pane = field(JSON.parse(runHerdr(run, bound, 'agent', 'get', start.name)), 'result', 'agent', 'pane_id')
    if (typeof pane !== 'string' || pane === '') throw new HostCommandFailed(`host ${host.name} has ${start.name} but gave no pane id`)
    return pane
  }
  const env = Object.entries(start.env).flatMap(([key, value]) => ['--env', `${key}=${value}`])
  const created = JSON.parse(runHerdr(run, bound, 'workspace', 'create', '--cwd', start.cwd, '--label', start.name, '--no-focus', ...env)) as unknown
  const workspace = field(created, 'result', 'workspace', 'workspace_id') ?? field(created, 'result', 'workspace_id')
  const pane = field(created, 'result', 'root_pane', 'pane_id')
  try {
    if (typeof pane !== 'string' || pane === '') throw new HostCommandFailed(`host ${host.name} gave no root pane for the workspace`)
    runHerdr(run, bound, 'agent', 'start', start.name, '--kind', start.kind, '--pane', pane, '--timeout', '30000',
      ...(start.args.length === 0 ? [] : ['--', ...start.args]))
    return pane
  } catch (error) {
    // Only a host that answered is told to close: after a lost connection the agent may be running.
    if (error instanceof HostCommandFailed && typeof workspace === 'string') {
      try { runHerdr(run, bound, 'workspace', 'close', workspace) } catch { /* keep the start fault */ }
    }
    throw error
  }
}

export const herdrControl = (panes: HerdrPanes, run: (program: string, args: string[]) => string, session: string): PaneControl => ({
  hasAgent: panes.hasAgent,
  sendPrompt: panes.sendPrompt,
  sendKeys: panes.sendKeys,
  stopTurn: panes.stopTurn,
  close: async (name, pane) => {
    if (pane !== null) return panes.closeWorkspace(name, pane as never)
    if (!panes.hasAgent(name)) return
    const found = field(JSON.parse(runHerdr(run, herdrSession({ session }), 'agent', 'get', name)), 'result', 'agent', 'pane_id')
    if (typeof found === 'string' && found !== '') await panes.closeWorkspace(name, found as never)
  },
  observe: (pane, name) => panes.observePane(pane as never, name),
})

/** A tmux session holds one agent; its name carries the instance's session so two instances never collide. */
export const tmuxName = (session: string, name: string): string => `positronic-${session}-${name}`

export function startInTmux(shell: Shell, host: HostConfig, session: string, start: AgentStart): string {
  const target = tmuxName(session, start.name)
  const command = ['env', ...Object.entries(start.env).map(([key, value]) => `${key}=${value}`), start.kind, ...start.args]
  // The new session's command is one word to tmux, which hands it to a shell.
  const line = command.map(quote).join(' ')
  shell(host, `tmux has-session -t ${quote(`=${target}`)} 2>/dev/null || tmux new-session -d -s ${quote(target)} -x 200 -y 50 -c ${quote(start.cwd)} ${quote(line)}`)
  return target
}

const TMUX_KEYS: Readonly<Record<string, string>> = {
  enter: 'Enter', escape: 'Escape', esc: 'Escape', up: 'Up', down: 'Down', left: 'Left', right: 'Right', tab: 'Tab', 'ctrl+c': 'C-c',
}

export function tmuxControl(shell: Shell, host: HostConfig, session: string): PaneControl {
  const target = (name: string): string => quote(`=${tmuxName(session, name)}:`)
  const has = (full: string): boolean =>
    shell(host, `tmux has-session -t ${quote(`=${full}`)} 2>/dev/null && echo yes || echo no`).trim() === 'yes'
  const keys = (name: string, list: readonly string[]): void => {
    if (list.length === 0) return
    shell(host, `tmux send-keys -t ${target(name)} ${list.map((key) => quote(TMUX_KEYS[key.toLowerCase()] ?? key)).join(' ')}`)
  }
  return {
    hasAgent: (name) => has(tmuxName(session, name)),
    sendPrompt: async (name, prompt) => {
      // Wait for the agent to draw something before pasting, so the first prompt is not lost.
      const ready = `i=0; while [ $i -lt 30 ] && ! tmux capture-pane -p -t ${target(name)} | grep -q .; do sleep 1; i=$((i+1)); done; sleep 2`
      shell(host, `set -e; ${ready}; printf '%s' ${quote(prompt)} | tmux load-buffer -b positronic - ; tmux paste-buffer -p -d -b positronic -t ${target(name)}; sleep 1; tmux send-keys -t ${target(name)} Enter`, 90_000)
    },
    sendKeys: async (name, list) => { keys(name, list) },
    stopTurn: async (name) => { keys(name, ['ctrl+c']) },
    close: async (name) => { shell(host, `tmux kill-session -t ${quote(`=${tmuxName(session, name)}`)} 2>/dev/null || true`) },
    observe: async (pane) => {
      const output = shell(host, `if tmux has-session -t ${quote(`=${pane}`)} 2>/dev/null; then echo open; tmux capture-pane -p -t ${quote(`=${pane}:`)} -S -80; else echo closed; fi`)
      const [first, ...screen] = output.split('\n')
      return first === 'open' ? { kind: 'open', screen: screen.join('\n') } : { kind: 'closed' }
    },
  }
}
