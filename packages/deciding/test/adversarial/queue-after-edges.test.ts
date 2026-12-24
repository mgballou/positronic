/**
 * Adversarial: the edges of c2f1eba, *"A row that is only waiting is not a
 * night with nothing to run"*.
 *
 * `someRowIsMerelyWaiting` treats a row whose unmet `after` names a task that
 * is "still in this run" as work in hand, and so holds `queue-empty`. "Still in
 * this run" is read as *not resolved*, which a row that can never start also
 * satisfies. A cycle, a self-dependency and a chain ending in a task nobody
 * queued all read as waiting, and so the desk is never asked while the run sits
 * in `dispatching` with nothing running.
 *
 * Fixture copied from `queue-empty-holds-for-a-waiting-row.test.ts`.
 */

import { describe, expect, it } from 'vitest'

import { reduce } from '../../src/reduce.js'
import { decide } from '../../src/decide.js'
import { EMPTY_RUN_STATE } from '../../src/event.js'
import type { RunSeed, RunState } from '../../src/event.js'
import {
  clockFace,
  costPerPoint,
  dollars,
  eventId,
  instant,
  mins,
  paneId,
  percent,
  taskId,
  zone,
} from '../../src/primitives.js'
import type { Task } from '../../src/queue.js'

const NOW = instant(1_790_211_645_415)

const ROOM = [
  {
    kind: 'reading' as const,
    percent: percent(24),
    resetFace: clockFace('11:20pm'),
    readAt: NOW,
    source: paneId('wC:p1'),
    paneState: 'working' as const,
  },
]

const POOLS = {
  claude: { concurrency: 3, budget: { shape: 'window' as const, ceilingPct: percent(95) } },
  gateway: { concurrency: 1, budget: { shape: 'seat' as const } },
}

const SEED: RunSeed = {
  zone: zone('America/New_York'),
  rate: costPerPoint(0.39),
  ceiling: percent(95),
  deadline: instant(NOW + mins(600)),
  concurrency: 5,
  idleSpan: mins(20),
  refill: true,
  recapWait: mins(10),
  taskKind: 'claude',
  taskAgents: { default: {}, byClass: {} },
  pools: POOLS,
}

const row = (id: string, over: Partial<Task> = {}): Task => ({
  id: taskId(id),
  budget: dollars(9.5),
  minutes: mins(120),
  lock: null,
  brief: `queue/briefs/${id}.md`,
  agent: { model: 'claude-opus-5', effort: 'medium' as const, pool: 'claude' },
  ...over,
})

const after = (...ids: string[]): NonNullable<Task['preconditions']> => [
  { kind: 'after', tasks: ids.map(taskId) },
]

const state = (queue: readonly Task[], over: Partial<RunState> = {}): RunState => ({
  ...EMPTY_RUN_STATE(SEED),
  phase: 'dispatching',
  readings: ROOM,
  queue,
  ...over,
})

const wakes = (out: ReturnType<typeof decide>): readonly string[] =>
  out.commands.flatMap((c) => (c.kind === 'wake' ? [c.prompt] : []))

describe('the controls, which hold on current main', () => {
  it('asks about a lone row whose `after` names a task nobody queued', () => {
    expect(
      wakes(decide(state([row('b', { preconditions: after('never-queued') })]), NOW)),
    ).toContain('queue-empty')
  })

  it('asks about a lone row waiting on a task the run abandoned', () => {
    const x = row('x')
    const alone = state([x, row('c', { preconditions: after('x') })], {
      started: [x.id],
      abandoned: [{ task: x.id, at: NOW, why: 'agent-crashed' }],
    })
    expect(wakes(decide(alone, NOW))).toContain('queue-empty')
  })
})

describe('an `after` that can never be met, with nothing running', () => {
  it('asks the desk about two rows that wait on each other', () => {
    const cycle = state([
      row('a', { preconditions: after('b') }),
      row('b', { preconditions: after('a') }),
    ])
    const out = decide(cycle, NOW)
    // Nothing is running and nothing can ever start. Holding the question here
    // leaves the run in `dispatching` until the deadline, saying nothing.
    expect(out.phase).toBe('dispatching')
    expect(wakes(out)).toContain('queue-empty')
  })

  it('asks the desk about a row that waits on itself', () => {
    const self = state([row('a', { preconditions: after('a') })])
    expect(wakes(decide(self, NOW))).toContain('queue-empty')
  })

  it('asks the desk about a chain whose last link names a task nobody queued', () => {
    // `b` alone would ask (the c2f1eba orphan case). `a` waits on `b`, `b` is
    // pending, so `a` reads as merely waiting and hides the orphan behind it.
    const chain = state([
      row('a', { preconditions: after('b') }),
      row('b', { preconditions: after('never-queued') }),
    ])
    expect(wakes(decide(chain, NOW))).toContain('queue-empty')
  })

  it('asks the desk about a row waiting on a task the run abandoned, behind a waiting row', () => {
    // `c` waits on `x`, which was abandoned — the orphan the c2f1eba test
    // already asks about when it is alone. Put `a` behind `c` and it is hidden.
    const x = row('x')
    const abandoned = state(
      [x, row('c', { preconditions: after('x') }), row('a', { preconditions: after('c') })],
      {
        started: [x.id],
        abandoned: [{ task: x.id, at: NOW, why: 'agent-crashed' }],
      },
    )
    expect(wakes(decide(abandoned, NOW))).toContain('queue-empty')
  })

  it('does not sit silent on the noon shape (no cutoff, no refill) over a cycle', () => {
    // `noon` in the live config: `until: null`, `refill: false`. The only
    // thing that ends this run is the 24-hour backstop, and while it sits the
    // lane claim is held, so the next day's noon cron is refused too.
    const noon = state(
      [row('a', { preconditions: after('b') }), row('b', { preconditions: after('a') })],
      { deadline: null, refill: false, startedAt: NOW },
    )
    const out = decide(noon, instant(NOW + mins(60 * 6)))
    const moved = out.phase !== 'dispatching' || wakes(out).length > 0
    expect(moved).toBe(true)
  })

  it('does not sit silent on the noon shape behind a prerequisite the run abandoned', () => {
    // The ordinary failure, not a typo: `x` crashed, `c` needs it. On a lane
    // that neither refills nor has a cutoff nothing asks and nothing reports.
    const x = row('x')
    const noon = state([x, row('c', { preconditions: after('x') })], {
      deadline: null,
      refill: false,
      startedAt: NOW,
      started: [x.id],
      abandoned: [{ task: x.id, at: NOW, why: 'agent-crashed' }],
    })
    const out = decide(noon, instant(NOW + mins(60 * 6)))
    const moved = out.phase !== 'dispatching' || wakes(out).length > 0
    expect(moved).toBe(true)
  })

  it('does not stay in dispatching forever on a lane with no cutoff', () => {
    // `until: null` — the noon lane's shape. No deadline ever closes the queue,
    // so a cycle is never settled, never reported, and never asked about.
    const noCutoff = state(
      [row('a', { preconditions: after('b') }), row('b', { preconditions: after('a') })],
      { deadline: null },
    )
    const out = decide(noCutoff, instant(NOW + mins(60 * 24)))
    const moved = out.phase !== 'dispatching' || wakes(out).length > 0
    expect(moved).toBe(true)
  })
})

describe('after-pass uses the recorded verdict', () => {
  const review = taskId('review')
  const deploy = row('deploy', { preconditions: [{ kind: 'after-pass', tasks: [review] }] })
  const finished = (verdict?: 'PASS' | 'FAIL') => reduce(
    state([row('review'), deploy, row('announce', { preconditions: after('deploy') })], { refill: false, started: [review] }),
    {
      kind: 'sentinel.seen', id: eventId('seen'), at: NOW, task: review, seenAt: NOW,
      outcome: 'PASS', next: null, ...(verdict === undefined ? {} : { verdict }),
    },
  )

  it.each(['FAIL', undefined] as const)('settles with a %s verdict even with downstream rows', (verdict) => {
    const run = finished(verdict)
    const out = decide(run, NOW)
    expect(out.commands.some((c) => c.kind === 'start-task')).toBe(false)
    expect(out.events).toContainEqual(expect.objectContaining({
      kind: 'run.no_room', task: deploy.id, detail: expect.stringContaining(verdict ?? 'missing verdict'),
    }))
    expect(out.phase).toBe('settling')
    const next = decide({ ...run, phase: out.phase }, NOW)
    const end = next.phase === 'feed-queue' ? decide({ ...run, phase: next.phase }, NOW) : next
    expect(end.phase).toBe('reporting')
  })

  const marker = 'var/liveness/deploy.json'
  const announce = row('announce', { preconditions: [{ kind: 'file-exists', glob: marker }] })
  const publish = row('publish', { preconditions: [{ kind: 'after-pass', tasks: [announce.id] }] })

  it.each(['FAIL', undefined] as const)('settles a refilling lane through a missing marker and an after-pass with verdict %s', (verdict) => {
    const run = { ...finished(verdict), refill: true, queue: [publish, announce, deploy, row('review')] }
    const out = decide(run, NOW)
    expect(out.phase).toBe('settling')
    expect(out.commands.some((c) => c.kind === 'start-task')).toBe(false)
    expect(decide({ ...run, phase: 'reporting' }, NOW).phase).toBe('reporting')
  })

  it('starts the marker consumer when the marker is already present', () => {
    const run = finished('FAIL')
    const withMarker = { ...run, queue: [row('review'), deploy, announce], world: { ...run.world, paths: [marker] } }
    const next = decide(withMarker, NOW)
    const out = next.phase === 'feed-queue' ? decide({ ...withMarker, phase: next.phase }, NOW) : next
    expect(out.commands).toContainEqual(expect.objectContaining({ kind: 'start-task', task: announce.id }))
    expect(out.commands).not.toContainEqual(expect.objectContaining({ kind: 'start-task', task: deploy.id }))
  })

  it('starts the dependent on PASS', () => {
    const run = finished('PASS')
    const next = decide(run, NOW)
    expect(next.phase).toBe('feed-queue')
    expect(decide({ ...run, phase: next.phase }, NOW).commands).toContainEqual(
      expect.objectContaining({ kind: 'start-task', task: deploy.id }),
    )
  })
})
