import { join, relative, sep } from 'node:path'

import { machineLocks } from '@positronic/locks'

import { CLONE_TIMEOUT_MS } from './checkout.js'
import type { HostConfig } from './config.js'
import { closeLeftPane, controlFor, isRemote } from './context.js'
import type { FleetContext } from './context.js'
import { agentWhy, inspectCheckout, promptWhy } from './eligibility.js'
import type { LocalCheckout, RowNeeds } from './eligibility.js'
import { placeStart } from './placement.js'
import type { Candidate, MemoryReading, Placement } from './placement.js'
import { memoryScript, readMemory } from './readers.js'
import type { Placed } from './store.js'
import { HostUnreachable } from './transport.js'

/** What placement needs to know about one row. */
export type Row = {
  readonly task: string
  readonly cwd: string
  /** The row's `host`, when it pins one. */
  readonly pin?: string
  readonly needs: RowNeeds
  /** The whole prompt the agent would be sent. */
  readonly prompt: string
  readonly progressPath?: string
  /** Why this start may not be on this machine; absent when it may. */
  readonly localBarred?: string
}

/** A new agent has not taken its memory yet, so its share is held back from readings this long. */
export const SETTLING_MS = 120_000

// In addition to the clone, allow for trust setup, grants and pane commands.
// An abandoned placement must eventually expire even if it never got a mux.
const REMOTE_START_MS = CLONE_TIMEOUT_MS + 5 * 60_000

function reserving(record: Placed, host: HostConfig, now: number): boolean {
  const pending = record.pane === null && host.reach.kind === 'ssh'
  return now - record.startedAt < (pending ? REMOTE_START_MS : SETTLING_MS)
}

export function memoryOf(context: FleetContext, host: HostConfig): MemoryReading {
  try {
    return readMemory(host.os, context.shell(host, memoryScript(host.os)))
  } catch (error) {
    return error instanceof HostUnreachable ? { kind: 'unreachable' } : { kind: 'unreadable' }
  }
}

/** Whether the record's agent is still there. A host that cannot say counts as still running. */
function stillRunning(context: FleetContext, record: Placed, host: HostConfig): boolean {
  if (record.stopPending) return true
  const pending = record.pane === null && reserving(record, host, context.now())
  if (record.pane === null && record.mux === null) return pending
  try {
    if (host.reach.kind === 'local') return context.local.hasAgent(record.task)
    return controlFor(context, host, record.mux ?? 'agent-server').hasAgent(record.task) || pending
  } catch {
    return true
  }
}

function load(context: FleetContext, host: HostConfig, records: readonly Placed[], reading: MemoryReading) {
  const here = records.filter((record) => record.host === host.name && (!record.ended || record.stopPending))
  const live = reading.kind === 'unreachable' ? here : here.filter((record) => stillRunning(context, record, host))
  const settling = live.filter((record) => !record.stopPending && reserving(record, host, context.now())).length
  return {
    agents: live.length,
    reading: reading.kind === 'ok' ? { kind: 'ok' as const, freeMiB: reading.freeMiB - settling * host.agentNeedMiB } : reading,
  }
}

/** Why the row cannot run on a second host, or the checkout it can be rebuilt from. */
export function remoteFit(context: FleetContext, row: Row): LocalCheckout | { readonly why: string } {
  const agent = agentWhy(row.needs)
  if (agent !== null) return { why: agent }
  const checkout = inspectCheckout(row.cwd, context.git)
  if ('why' in checkout) return checkout
  const why = promptFit(context, row, checkout.top)
  return why === null ? checkout : { why }
}

function promptFit(context: FleetContext, row: Row, localTop: string): string | null {
  if (row.progressPath !== undefined) {
    const progress = relative(localTop, row.progressPath)
    if (progress === '..' || progress.startsWith(`..${sep}`)) {
      return 'its saved progress is outside the checkout'
    }
  }
  return promptWhy(row.prompt, localTop, context.localRoots)
}

/** Read each host that could take the row, now, and pick one. */
export async function choose(context: FleetContext, row: Row): Promise<{ placement: Placement; checkout: LocalCheckout | null }> {
  const current = await context.store.all()
  const shelved = await context.store.shelved()
  const records = [
    ...current.filter((record) => record.task !== row.task),
    // A failed write can leave the same pending stop in both locations.
    ...shelved.filter((left) => !current.some((record) =>
      record.task !== row.task && record.stopPending && record.task === left.task &&
      record.host === left.host && record.startedAt === left.startedAt)),
  ]
  const pinned = row.pin === undefined ? context.hosts : context.hosts.filter((host) => host.name === row.pin)
  const fit = pinned.some((host) => host.reach.kind === 'ssh') ? remoteFit(context, row) : null
  const checkout = fit === null || 'why' in fit ? null : fit
  const candidates = pinned.map((host): Candidate => {
    const closing = shelved.some((record) => record.host === host.name && record.task === row.task)
    const ineligible = closing ? 'an earlier pane for this row is still to be closed'
      : host.reach.kind === 'local' ? row.localBarred : fit !== null && 'why' in fit ? fit.why : undefined
    const reading: MemoryReading = ineligible === undefined ? memoryOf(context, host) : { kind: 'unreadable' }
    return {
      name: host.name, local: host.reach.kind === 'local', ...load(context, host, records, reading),
      reserveMiB: host.reserveMiB, agentNeedMiB: host.agentNeedMiB, maxAgents: host.maxAgents,
      ...(ineligible === undefined ? {} : { ineligible }),
    }
  })
  const placement = placeStart(candidates, row.pin)
  for (const candidate of candidates) {
    if (candidate.ineligible !== undefined) continue
    const refusal = placement.refusals.find((entry) => entry.host === candidate.name)?.why ?? null
    await context.store.saw(candidate.name, { at: context.now(), reading: candidate.reading, refusal })
  }
  return { placement, checkout }
}

const fresh = (context: FleetContext, row: Row, host: string, checkout: LocalCheckout | null): Placed => ({
  task: row.task, host, startedAt: context.now(), localCwd: row.cwd,
  localTop: checkout?.top ?? row.cwd, branch: checkout?.branch ?? null,
  mux: null, pane: null, remoteCwd: null, remoteTop: null, sentinel: null, briefed: false,
  unreachableSince: null, ended: false, stopPending: false, landed: null, unparsed: null,
})

/** How long one start waits for another to be placed: longer than a read of an unreachable host. */
const TURN_WAIT_MS = 60_000

/**
 * Place one start and record it. Starts are placed one at a time across this
 * instance's daemons, so each sees the slots the earlier ones took.
 */
export async function placeRow(context: FleetContext, row: Row): Promise<Placement> {
  const locks = machineLocks({ instance: context.instance, root: join(context.stateDirectory, 'hosts', 'locks') })
  const turn = await locks.acquire({ kind: 'resource', resource: 'host-placement' }, { wait: TURN_WAIT_MS })
  if (turn.kind !== 'held') return { kind: 'wait', why: 'another start is still being placed', refusals: [] }
  try {
    return await placeInTurn(context, row)
  } finally {
    await turn.lock.release()
  }
}

/** A row whose earlier start on a host got no answer stays with that host, so it never runs on two. */
async function placeInTurn(context: FleetContext, row: Row): Promise<Placement> {
  const prior = await context.store.read(row.task)
  // `mux` is set once a start has reached the host; only the host can say whether it made an agent.
  if (prior !== null && !prior.ended && prior.mux !== null && isRemote(context, prior.host)) {
    const host = context.hosts.find((entry) => entry.name === prior.host)!
    try {
      if (controlFor(context, host, prior.mux).hasAgent(row.task)) {
        const why = promptFit(context, row, prior.localTop)
        if (why !== null) return { kind: 'wait', why, refusals: [] }
        return { kind: 'place', host: prior.host, refusals: [] }
      }
    } catch {
      return { kind: 'wait', why: `waiting for ${prior.host}, where an earlier start may be running`, refusals: [] }
    }
  }
  const { placement, checkout } = await choose(context, row)
  if (placement.kind === 'place') {
    // A lost agent's pane is closed before the row starts again, or remembered until its host answers.
    if (prior !== null && prior.stopPending && isRemote(context, prior.host) && !(await closeLeftPane(context, prior))) {
      if (placement.host === prior.host) return { kind: 'wait', why: `waiting for ${prior.host} to close an earlier pane`, refusals: [] }
      await context.store.shelve(prior)
    }
    await context.store.write(fresh(context, row, placement.host, isRemote(context, placement.host) ? checkout : null))
  }
  return placement
}
