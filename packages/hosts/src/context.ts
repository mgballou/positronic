import type { HarnessLaunch, PaneId } from '@positronic/deciding'
import type { HerdrRun } from '@positronic/runtime'

import type { HostConfig } from './config.js'
import type { Git } from './eligibility.js'
import { herdrControl, runOn, tmuxControl } from './panes.js'
import type { HerdrPanes, Multiplexer, PaneControl } from './panes.js'
import type { HostStore, Placed } from './store.js'
import type { Shell } from './transport.js'

export type PaneSight =
  | { readonly kind: 'closed' }
  | {
      readonly kind: 'open'
      readonly screen: string
      readonly working?: boolean
      readonly blocked?: { readonly command: string | null }
      /** The status read succeeded even though the screen could not be read. */
      readonly screenFault?: string
    }
/** `unknown`: the host did not answer, which says nothing about the agent. */
export type HostedSight = PaneSight | { readonly kind: 'unknown' }

/** The pane runtime of this machine, as the daemon already uses it. */
export type LocalRuntime = {
  readonly probe: () => Promise<void>
  readonly hasAgent: (name: string) => boolean
  readonly launch: (request: HarnessLaunch) => Promise<{ runner: string }>
  readonly sendPrompt: (name: string, prompt: string) => Promise<void>
  readonly sendKeys: (name: string, keys: readonly string[]) => Promise<void>
  readonly closeWorkspace: (name: string, pane?: PaneId, confirmClosed?: (pane: PaneId) => void) => Promise<void>
  readonly stopTurn: (name: string) => Promise<void>
  readonly observePane: (pane: PaneId, task?: string) => Promise<PaneSight>
}

export type FleetOptions = {
  readonly hosts: readonly HostConfig[]
  readonly instance: string
  readonly session: string
  /** This instance's state folder here, which holds `sentinels/` and `hosts/`. */
  readonly stateDirectory: string
  /** Folders of this machine a remote agent's prompt must not need. */
  readonly localRoots: readonly string[]
  readonly local: LocalRuntime
  /** The same herdr calls the daemon makes here, sent through another runner. */
  readonly herdrPanes: (run: HerdrRun) => HerdrPanes
  readonly shell: Shell
  readonly git: Git
  readonly now: () => number
}

export type FleetContext = FleetOptions & { readonly store: HostStore }

export const hostNamed = (context: FleetContext, name: string): HostConfig | undefined =>
  context.hosts.find((host) => host.name === name)

export const isRemote = (context: FleetContext, name: string): boolean => hostNamed(context, name)?.reach.kind === 'ssh'

export const controlFor = (context: FleetContext, host: HostConfig, mux: Multiplexer): PaneControl => mux === 'tmux'
  ? tmuxControl(context.shell, host, context.session)
  : herdrControl(context.herdrPanes(runOn(context.shell, host)), runOn(context.shell, host), context.session)

export const save = async (context: FleetContext, record: Placed, patch: Partial<Placed>): Promise<Placed> => {
  const next = { ...record, ...patch }
  await context.store.write(next)
  return next
}

/** Close the pane of an agent the run is done with; false while its host will not. */
export async function closeLeftPane(context: FleetContext, record: Placed): Promise<boolean> {
  try {
    await controlFor(context, hostNamed(context, record.host)!, record.mux ?? 'agent-server').close(record.task, record.pane)
    return true
  } catch (error) {
    return /\b(?:workspace|pane)_not_found\b/.test(String(error))
  }
}

/** A remote pane's id says which host and pane control it is on, so the run log alone finds it. */
export const remotePaneId = (host: string, mux: Multiplexer, pane: string): string => `ssh:${host}:${mux}:${pane}`

export function parsePaneId(id: string): { host: string; mux: Multiplexer; pane: string } | null {
  const match = /^ssh:([a-z][a-z0-9_-]*):(agent-server|tmux):(.+)$/.exec(id)
  return match === null ? null : { host: match[1]!, mux: match[2] as Multiplexer, pane: match[3]! }
}
