import { nextRunnerFor, pinnedChainFor, poolAgentFor, poolFor, queueView, sourceId } from '@positronic/deciding'
import type { ChosenAgent, EventDraft, Instant, RunState, Task } from '@positronic/deciding'

import type { HostFleet } from './fleet.js'
import type { Row } from './place.js'
import type { Placement } from './placement.js'

/** A hold reason that starts this way is one the daemon lifts once a host can take the row. */
export const HOST_HOLD = 'host-wait'

/** How often a held row's hosts are read again. */
export const RECHECK_MS = 15_000

const FROM_HOSTS = { kind: 'source', source: sourceId('daemon-host-placement') } as const

export type RowSource = {
  readonly folder: string
  /** The prompt the row's agent would be sent. */
  readonly prompt: (task: Task, state: RunState, agent: ChosenAgent) => Promise<string>
}

/** One link of a row's runner chain, and the pool it draws on. */
export type Runner = { readonly agent: ChosenAgent; readonly pool: string }

/** Every runner the row could start with, first choice first. */
function runnersOf(task: Task, state: RunState): readonly [Runner, ...Runner[]] {
  const fallback = state.taskKind ?? 'claude'
  const runner = (agent: ChosenAgent): Runner => ({ agent, pool: poolFor(agent, agent.kind ?? fallback) })
  const [first = {}, ...rest] = pinnedChainFor(task, state.taskAgents, fallback, state.pools)
  return [runner(first), ...rest.map(runner)]
}

/** What placement needs from a queued task, for one runner of its chain: the first unless one was selected. */
export async function rowFor(task: Task, state: RunState, source: RowSource, runner = runnersOf(task, state)[0], prompt?: string): Promise<Row> {
  const chosen = runner.agent
  const kind = chosen.kind ?? state.taskKind ?? 'claude'
  const promptAgent: ChosenAgent = kind === 'claude' || kind === 'codex' ? { ...chosen, kind } : chosen
  return {
    task: String(task.id),
    cwd: String(task.cwd ?? source.folder),
    ...(task.host === undefined ? {} : { pin: task.host }),
    needs: {
      kind,
      sourceFiles: chosen.envFile !== undefined || chosen.settings !== undefined,
      // The settings file the pane would load, inherited ones included, as dispatch resolves it.
      poolSettings: kind === 'claude' && poolAgentFor(runner.pool, state.pools).settings !== undefined,
      env: chosen.env ?? {},
    },
    prompt: prompt ?? await source.prompt(task, state, promptAgent),
    ...(task.resumeOf === undefined || task.stateFile === undefined ? {} : { progressPath: String(task.stateFile) }),
  }
}

/**
 * Where the row could start now, without recording anything: the first of the
 * runners some host can take, else why the first of them cannot.
 */
export async function previewRow(
  fleet: HostFleet, task: Task, state: RunState, source: RowSource, runners: readonly Runner[] = runnersOf(task, state),
): Promise<Placement> {
  const [first, ...rest] = runners
  const placement = await fleet.wouldPlace(await rowFor(task, state, source, first))
  if (placement.kind === 'place') return placement
  for (const runner of rest) {
    const other = await fleet.wouldPlace(await rowFor(task, state, source, runner))
    if (other.kind === 'place') return other
  }
  return placement
}

/**
 * The runners a lifted row could start with: the one dispatch would take now,
 * or, when it would only wait on a pool, that one and every one it can fall to.
 * Lifting for any other would hold the row again on the next tick.
 */
function eligibleRunners(task: Task, state: RunState, now: Instant): readonly Runner[] {
  const runners = runnersOf(task, state)
  const next = nextRunnerFor(task, state, now)
  return runners.slice(next.chainIndex, next.ready ? next.chainIndex + 1 : undefined)
}

const held = (state: RunState, task: Task): { readonly why: string } | undefined =>
  (state.heldRows ?? []).find((row) => row.task === task.id)

/**
 * The daemon's two placement steps. `admit` runs as a row is about to start:
 * it places the row or holds it. `lift` runs between ticks: it releases a hold
 * once some host can take the row. A held row takes no lock, pane or seat.
 */
export function placementHolds(fleet: HostFleet, source: RowSource, now: () => number) {
  const checked = new Map<string, number>()
  const barred = new Map<string, string>()
  const base = (state: RunState) => ({ at: now() as Instant, origin: FROM_HOSTS, causedBy: state.recent.at(-1)?.id ?? null })
  return {
    /** Keep the row's next starts off this machine for the reason given; null lifts that. */
    barLocal: (task: string, why: string | null): void => {
      if (why === null) barred.delete(task)
      else barred.set(task, why)
    },
    admit: async (task: Task, state: RunState, append: (event: EventDraft) => Promise<unknown>, runner?: Runner, prompt?: string): Promise<string | false> => {
      const localBarred = barred.get(String(task.id))
      const placement = await fleet.place({
        ...await rowFor(task, state, source, runner, prompt), ...(localBarred === undefined ? {} : { localBarred }),
      })
      if (placement.kind === 'place') return placement.host
      checked.set(String(task.id), now())
      if (held(state, task) === undefined) {
        await append({
          ...base(state), kind: 'task.held', task: task.id, cwd: String(task.cwd ?? source.folder),
          file: 'positronic.config.json', why: `${HOST_HOLD}: ${placement.why}`,
        })
      }
      return false
    },
    lift: async (state: RunState, append: (event: EventDraft) => Promise<unknown>): Promise<boolean> => {
      await fleet.retryStops()
      const waiting = new Map(queueView(state).flatMap((queued) =>
        queued.kind === 'pending' && !state.started.includes(queued.task.id) ? [[String(queued.task.id), queued.task] as const] : []))
      let changed = false
      for (const hold of state.heldRows ?? []) {
        if (!hold.why.startsWith(HOST_HOLD)) continue
        const task = waiting.get(String(hold.task))
        if (task !== undefined) {
          if (now() - (checked.get(String(task.id)) ?? 0) < RECHECK_MS) continue
          checked.set(String(task.id), now())
          const runners = eligibleRunners(task, state, now() as Instant)
          if ((await previewRow(fleet, task, state, source, runners)).kind !== 'place') continue
        }
        await append({ ...base(state), kind: 'task.unheld', task: hold.task })
        changed = true
      }
      return changed
    },
  }
}

export type PlacementHolds = ReturnType<typeof placementHolds>
