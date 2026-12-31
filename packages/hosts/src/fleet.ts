import type { HarnessLaunch, PaneId } from '@positronic/deciding'

import type { HostConfig } from './config.js'
import { closeLeftPane, controlFor, hostNamed, isRemote, parsePaneId, save } from './context.js'
import type { FleetContext, FleetOptions, HostedSight, LocalRuntime } from './context.js'
import { launchRemote, remoteBrief } from './launch.js'
import { choose, placeRow } from './place.js'
import type { Row } from './place.js'
import type { Placement } from './placement.js'
import { pullSentinel } from './sentinel.js'
import { hostStore } from './store.js'
import type { Placed } from './store.js'
import type { PaneControl } from './panes.js'

/** After a host fails to answer, leave it alone this long, so one sleeping machine does not stall every tick. */
export const RETRY_MS = 20_000

type Target = { readonly host: HostConfig; readonly record: Placed; readonly control: PaneControl }

/** The remote host and pane control of a task still in flight there; null for a local one. */
async function remoteTarget(context: FleetContext, task: string): Promise<Target | null> {
  const record = await context.store.read(task)
  if (record === null || (record.ended && !record.stopPending) || !isRemote(context, record.host)) return null
  const host = hostNamed(context, record.host)!
  return { host, record, control: controlFor(context, host, record.mux ?? 'agent-server') }
}

const end = async (context: FleetContext, task: string, stopPending = false): Promise<void> => {
  const record = await context.store.read(task)
  if (record !== null && (!record.ended || record.stopPending !== stopPending)) await save(context, record, { ended: true, stopPending })
}

/** Unknown while the host stays silent inside its grace; past it the agent counts as lost, which reads as closed. */
async function silent(context: FleetContext, graceMinutes: number, record: Placed): Promise<HostedSight> {
  const since = record.unreachableSince ?? context.now()
  const lost = context.now() - since >= graceMinutes * 60_000
  await save(context, record, { unreachableSince: since, ...(lost ? { ended: true, stopPending: true } : {}) })
  return lost ? { kind: 'closed' } : { kind: 'unknown' }
}

/** Read a remote agent's pane, then its sentinel, so a pane that has gone is judged with the sentinel in hand. */
function paneReader(context: FleetContext, waiting: Map<string, number>) {
  return async (id: string, task: string | undefined): Promise<HostedSight> => {
    const parsed = parsePaneId(id)!
    const record = task === undefined
      ? (await context.store.all()).find((entry) => entry.host === parsed.host && entry.pane === parsed.pane) ?? null
      : await context.store.read(task)
    const host = hostNamed(context, parsed.host)
    if (record === null || host === undefined) return { kind: 'unknown' }
    if (record.ended) return { kind: 'closed' }
    if (context.now() < (waiting.get(host.name) ?? 0)) return silent(context, host.graceMinutes, record)
    try {
      const sight = await controlFor(context, host, parsed.mux).observe(parsed.pane, record.task)
      const heard = await pullSentinel(context, host, record, sight.kind === 'closed')
      await save(context, heard, { unreachableSince: null, ...(sight.kind === 'closed' ? { ended: true } : {}) })
      return sight
    } catch {
      waiting.set(host.name, context.now() + RETRY_MS)
      return silent(context, host.graceMinutes, record)
    }
  }
}

/** The daemon's pane runtime with each task routed to the host it was placed on. */
function routedRuntime(context: FleetContext, waiting: Map<string, number>) {
  const local: LocalRuntime = context.local
  const readRemote = paneReader(context, waiting)
  return {
    probe: local.probe,
    hasAgent: async (name: string): Promise<boolean> => {
      const target = await remoteTarget(context, name)
      return target === null ? local.hasAgent(name) : target.control.hasAgent(name)
    },
    launch: async (request: HarnessLaunch): Promise<{ runner: string }> => {
      const target = request.name === undefined ? null : await remoteTarget(context, request.name)
      if (target !== null) return launchRemote(context, target.host, target.record, request)
      const launched = await local.launch(request)
      const record = request.name === undefined ? null : await context.store.read(request.name)
      if (record !== null && !record.ended) await save(context, record, { pane: launched.runner })
      return launched
    },
    sendPrompt: async (name: string, prompt: string): Promise<void> => {
      const target = await remoteTarget(context, name)
      if (target === null) return local.sendPrompt(name, prompt)
      await target.control.sendPrompt(name, target.record.briefed ? prompt : remoteBrief(prompt, target.record))
      await save(context, target.record, { briefed: true })
    },
    sendKeys: async (name: string, keys: readonly string[]): Promise<void> => {
      const target = await remoteTarget(context, name)
      return target === null ? local.sendKeys(name, keys) : target.control.sendKeys(name, keys)
    },
    stopTurn: async (name: string): Promise<void> => {
      const target = await remoteTarget(context, name)
      return target === null ? local.stopTurn(name) : target.control.stopTurn(name)
    },
    closeWorkspace: async (name: string, pane?: PaneId, confirmClosed?: (pane: PaneId) => void): Promise<void> => {
      const target = await remoteTarget(context, name)
      if (target === null) {
        const record = await context.store.read(name)
        if (record !== null && isRemote(context, record.host)) return
        if (pane !== undefined && parsePaneId(pane) !== null) return
        await local.closeWorkspace(name, pane, confirmClosed)
        return end(context, name)
      }
      // Stopping closes the pane only: the checkout and its pushed branch stay.
      try {
        await target.control.close(name, target.record.pane)
      } catch (error) {
        if (!/\b(?:workspace|pane)_not_found\b/.test(String(error))) {
          await end(context, name, true)
          throw error
        }
      }
      await end(context, name)
    },
    observePane: async (pane: PaneId, task?: string): Promise<HostedSight> => {
      if (parsePaneId(pane) !== null) return readRemote(pane, task)
      const sight = await local.observePane(pane, task)
      if (sight.kind === 'closed' && task !== undefined) await end(context, task)
      return sight
    },
  }
}

async function retryStops(context: FleetContext, waiting: Map<string, number>): Promise<void> {
  const owed = [
    ...(await context.store.all()).filter((record) => record.stopPending)
      .map((record) => ({ record, done: () => end(context, record.task) })),
    ...(await context.store.shelved()).map((record) => ({ record, done: () => context.store.drop(record) })),
  ]
  for (const { record, done } of owed) {
    const host = hostNamed(context, record.host)
    if (host === undefined || context.now() < (waiting.get(host.name) ?? 0)) continue
    if (await closeLeftPane(context, record)) await done()
    else waiting.set(host.name, context.now() + RETRY_MS)
  }
}

/**
 * Positronic's agent hosts: the routed pane runtime, placement, and what the
 * daemon asks between ticks.
 */
export function hostFleet(options: FleetOptions) {
  const context: FleetContext = { ...options, store: hostStore(options.stateDirectory) }
  const waiting = new Map<string, number>()
  const runtime = routedRuntime(context, waiting)
  return {
    runtime,
    /** Pick a host for this start and record it, or say why the row waits. */
    place: (row: Row): Promise<Placement> => placeRow(context, row),
    /** Whether some host could take the row now, without recording anything. */
    wouldPlace: async (row: Row): Promise<Placement> => (await choose(context, row)).placement,
    isRemoteHost: (name: string): boolean => isRemote(context, name),
    /** True while the row's host is not answering, so nothing should be concluded about its agent. */
    isUnknown: async (task: string): Promise<boolean> => {
      const record = await context.store.read(task)
      return record !== null && !record.ended && record.unreachableSince !== null
    },
    /** True while the row's agent works in a checkout on another machine, so its folder here says nothing about it. */
    isElsewhere: async (task: string): Promise<boolean> => {
      const record = await context.store.read(task)
      return record !== null && !record.ended && isRemote(context, record.host)
    },
    /** Close the panes of finished or lost agents whose host did not answer when asked. */
    retryStops: () => retryStops(context, waiting),
  }
}

export type HostFleet = ReturnType<typeof hostFleet>
