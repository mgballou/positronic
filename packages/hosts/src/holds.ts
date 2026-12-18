import { pinnedChainFor, queueView, sourceId } from '@positronic/deciding'
import type { EventDraft, Instant, RunState, Task } from '@positronic/deciding'

import type { HostFleet } from './fleet.js'
import type { Row } from './place.js'

/** A hold reason that starts this way is one the daemon lifts once a host can take the row. */
export const HOST_HOLD = 'host-wait'

/** How often a held row's hosts are read again. */
export const RECHECK_MS = 15_000

const FROM_HOSTS = { kind: 'source', source: sourceId('daemon-host-placement') } as const

export type RowSource = {
  readonly folder: string
  /** The prompt the row's agent would be sent. */
  readonly prompt: (task: Task) => Promise<string>
}

/** What placement needs from a queued task, read from the agent its chain starts with. */
export async function rowFor(task: Task, state: RunState, source: RowSource): Promise<Row> {
  const chosen = pinnedChainFor(task, state.taskAgents, state.taskKind ?? 'claude', state.pools)[0] ?? {}
  const kind = chosen.kind ?? state.taskKind ?? 'claude'
  const pool = state.pools?.[chosen.pool ?? kind]
  return {
    task: String(task.id),
    cwd: String(task.cwd ?? source.folder),
    ...(task.host === undefined ? {} : { pin: task.host }),
    needs: {
      kind,
      sourceFiles: chosen.envFile !== undefined || chosen.settings !== undefined,
      poolSettings: kind === 'claude' && pool !== undefined && 'settings' in pool && pool.settings !== undefined,
      env: chosen.env ?? {},
    },
    prompt: await source.prompt(task),
  }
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
  const base = (state: RunState) => ({ at: now() as Instant, origin: FROM_HOSTS, causedBy: state.recent.at(-1)?.id ?? null })
  return {
    admit: async (task: Task, state: RunState, append: (event: EventDraft) => Promise<unknown>): Promise<boolean> => {
      const placement = await fleet.place(await rowFor(task, state, source))
      if (placement.kind === 'place') return true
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
          if ((await fleet.wouldPlace(await rowFor(task, state, source))).kind !== 'place') continue
        }
        await append({ ...base(state), kind: 'task.unheld', task: hold.task })
        changed = true
      }
      return changed
    },
  }
}

export type PlacementHolds = ReturnType<typeof placementHolds>
