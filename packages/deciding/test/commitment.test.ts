import { describe, expect, it } from 'vitest'

import { runnerSpend } from '../src/calibrate.js'
import type { Spend } from '../src/calibrate.js'
import type { FreeRoom, LockHold, WorldEvidence } from '../src/commitment.js'
import {
  freeRoom,
  globMatches,
  preconditionMet,
  remainingCommitment,
  runnable,
} from '../src/commitment.js'
import type { Headroom } from '../src/headroom.js'
import type { When } from '../src/commitment.js'
import { payingWindow } from '../src/commitment.js'
import {
  addTo,
  dollars,
  hours,
  instant,
  lockId,
  mins,
  paneId,
  sourceId,
  taskId,
} from '../src/primitives.js'
import type { ExternalEvent, Precondition, Task } from '../src/queue.js'

const GPU = lockId('gpu')
const GAUNTLET = taskId('threejs-gauntlet-vs-the-pipeline')
const STYLE = taskId('style-transfer-feminine-presentation')

const task = (id: string, over: Partial<Task> = {}): Task => ({
  id: taskId(id),
  budget: dollars(14),
  minutes: mins(120),
  lock: null,
  brief: 'queue/briefs/x.md',
  ...over,
})

const measured = (n: number): Spend => ({
  kind: 'measured',
  dollars: dollars(n),
  from: 'transcript',
  at: instant(0),
})

const UNMEASURED: Spend = { kind: 'unmeasured', why: 'the pane dropped the cost field' }

const NOTHING: WorldEvidence = { finished: [], paths: [], signals: [] }
const NO_LOCKS: readonly LockHold[] = []

/** 01:03 on 27 August 2026, the moment the run refused everything it had. */
const NOW = instant(1787807016598)
const WHEN: When = { now: NOW, deadline: null }

describe('what running tasks have committed and not yet spent', () => {
  it('is nothing when nothing runs', () => {
    expect(remainingCommitment([], () => measured(0))).toBe(0)
  })

  it('is the budget less what has been spent', () => {
    const running = [{ task: task('a', { budget: dollars(40) }) }]
    expect(remainingCommitment(running, () => measured(12))).toBe(28)
  })

  it('never goes below nothing when a task overspends', () => {
    const running = [{ task: task('a', { budget: dollars(7) }) }]
    expect(remainingCommitment(running, () => measured(13.84))).toBe(0)
  })

  it('reserves the whole budget when spend could not be measured', () => {
    const running = [{ task: task('a', { budget: dollars(40) }) }]
    expect(remainingCommitment(running, () => UNMEASURED)).toBe(40)
  })

  it('reserves the budget when a runner allowance has no dollar reading', () => {
    const running = [{ task: task('render', { budget: dollars(40) }) }]
    const spend = runnerSpend('codex', instant(0))
    if (spend === null) throw new Error('Codex must carry an explicit unavailable reading')

    expect(remainingCommitment(running, () => spend)).toBe(40)
  })

  it('sums across running tasks', () => {
    const running = [
      { task: task('a', { budget: dollars(40) }) },
      { task: task('b', { budget: dollars(14) }) },
    ]
    expect(remainingCommitment(running, () => measured(4))).toBe(46)
  })
})

describe('room left for a new task', () => {
  const ROOM: Headroom = {
    kind: 'room',
    dollars: dollars(16.77),
    until: instant(0),
    from: paneId('wG:p1'),
    afterReset: dollars(29.75),
    toExhaustion: dollars(21.0),
  }

  it('takes the commitment off the headroom', () => {
    const r = freeRoom(ROOM, dollars(4))
    expect(r.kind === 'known' ? r.dollars : null).toBeCloseTo(12.77)
  })

  it('is none when the window is full', () => {
    expect(
      freeRoom({ kind: 'full', until: instant(0), from: paneId('w') }, dollars(0)).kind,
    ).toBe('none')
  })

  it('is unknown rather than nothing when the window could not be read', () => {
    expect(freeRoom({ kind: 'unknown', why: 'all-stale' }, dollars(0)).kind).toBe('unknown')
  })

  it('carries why it is unknown', () => {
    const r = freeRoom({ kind: 'unknown', why: 'unparseable' }, dollars(0))
    expect(r.kind === 'unknown' ? r.why : null).toBe('unparseable')
  })

  it('never goes below nothing when the commitment exceeds the headroom', () => {
    const r = freeRoom(ROOM, dollars(100))
    expect(r.kind === 'known' ? r.dollars : null).toBe(0)
  })
})

describe('globs', () => {
  it('matches a star within a segment', () => {
    expect(globMatches('assets/*.png', 'assets/a1.png')).toBe(true)
  })

  it('does not let a star cross a segment', () => {
    expect(globMatches('assets/*.png', 'assets/a1/b.png')).toBe(false)
  })

  it('lets a double star cross segments', () => {
    expect(globMatches('assets/**/meta.json', 'assets/a1/b/meta.json')).toBe(true)
  })

  it('does not match a different extension', () => {
    expect(globMatches('assets/*.png', 'assets/a1.jpg')).toBe(false)
  })

  it('treats a dot literally', () => {
    expect(globMatches('a.png', 'axpng')).toBe(false)
  })

  it('matches §6.5’s own worked glob against the absolute path a source reports', () => {
    expect(globMatches('assets/a1/*.png', '/tmp/agent-repo/assets/a1/render.png')).toBe(true)
  })

  it('matches a relative glob only at a segment boundary', () => {
    expect(globMatches('sets/a1/*.png', '/tmp/agent-repo/assets/a1/render.png')).toBe(false)
  })

  it('still anchors a glob that says it is absolute', () => {
    expect(globMatches('/tmp/agent-repo/assets/*.png', '/other/agent-repo/assets/a.png')).toBe(
      false,
    )
  })

  it('matches an absolute glob against the path it names', () => {
    expect(globMatches('/tmp/agent-repo/assets/*.png', '/tmp/agent-repo/assets/a.png')).toBe(
      true,
    )
  })
})

describe('preconditions', () => {
  it('always is always met', () => {
    expect(preconditionMet({ kind: 'always' }, NOTHING, NOW)).toBe(true)
  })

  it('after is met once every named task finished', () => {
    const world = { ...NOTHING, finished: [GAUNTLET] }
    expect(preconditionMet({ kind: 'after', tasks: [GAUNTLET] }, world, NOW)).toBe(true)
  })

  it('after is unmet while one named task has not', () => {
    const world = { ...NOTHING, finished: [GAUNTLET] }
    expect(preconditionMet({ kind: 'after', tasks: [GAUNTLET, STYLE] }, world, NOW)).toBe(false)
  })

  it('file-exists is met by a path the world has seen', () => {
    const world = { ...NOTHING, paths: ['assets/a1/render.png'] }
    expect(preconditionMet({ kind: 'file-exists', glob: 'assets/**/*.png' }, world, NOW)).toBe(
      true,
    )
  })

  it('file-exists is unmet while nothing landed', () => {
    expect(
      preconditionMet({ kind: 'file-exists', glob: 'assets/**/*.png' }, NOTHING, NOW),
    ).toBe(false)
  })

  it('signal is met by an event from the source it names', () => {
    const world = {
      ...NOTHING,
      signals: [
        { source: sourceId('path'), at: instant(0), kind: 'file-appeared', payload: null },
      ],
    }
    expect(
      preconditionMet(
        {
          kind: 'signal',
          source: sourceId('path'),
          match: { kind: 'event-kind', is: 'file-appeared' },
        },
        world,
        NOW,
      ),
    ).toBe(true)
  })

  it('signal is unmet by an event from a different source', () => {
    const world = {
      ...NOTHING,
      signals: [
        { source: sourceId('process'), at: instant(0), kind: 'file-appeared', payload: null },
      ],
    }
    expect(
      preconditionMet(
        { kind: 'signal', source: sourceId('path'), match: { kind: 'any' } },
        world,
        NOW,
      ),
    ).toBe(false)
  })
})

/**
 * 22 September, 12:12:37 AM: a measurement ran for eight minutes against a
 * hand-started llama-server holding 12.5 GB. The gate that would have caught
 * it is a command read every minute, and a latch on the first free reading
 * would have waved the row through all night.
 */
describe('a signal that has to be fresh', () => {
  const GPU_SOURCE = sourceId('gpu')
  const reading = (ago: number, code: number) => ({
    source: GPU_SOURCE,
    at: instant(NOW - ago),
    kind: 'process-exited',
    payload: { code },
  })
  const FREE: Precondition = {
    kind: 'signal',
    source: GPU_SOURCE,
    match: { kind: 'field', field: 'code', equals: 0 },
    withinMs: mins(2),
  }
  const LATCH: Precondition = {
    kind: 'signal',
    source: GPU_SOURCE,
    match: { kind: 'field', field: 'code', equals: 0 },
  }
  const world = (...signals: ExternalEvent[]): WorldEvidence => ({ ...NOTHING, signals })

  it('is met by a matching reading inside the window', () => {
    expect(preconditionMet(FREE, world(reading(30_000, 0)), NOW)).toBe(true)
  })

  it('is unmet once the only matching reading has aged out', () => {
    expect(preconditionMet(FREE, world(reading(180_000, 0)), NOW)).toBe(false)
  })

  it('is unmet when a newer reading says held, though an older one inside the window said free', () => {
    expect(preconditionMet(FREE, world(reading(90_000, 0), reading(20_000, 1)), NOW)).toBe(
      false,
    )
  })

  it('reads the newest event from its own source and no other', () => {
    const other = { ...reading(10_000, 1), source: sourceId('ci') }
    expect(preconditionMet(FREE, world(reading(20_000, 0), other), NOW)).toBe(true)
  })

  it('is unmet with no reading at all', () => {
    expect(preconditionMet(FREE, NOTHING, NOW)).toBe(false)
  })

  it('without a window still latches on the first match, as it always has', () => {
    expect(preconditionMet(LATCH, world(reading(90_000_000, 0), reading(20_000, 1)), NOW)).toBe(
      true,
    )
  })

  it('reads each signal once for a wait that asks again as the list grows, and latches when one meets it', () => {
    let looked = 0
    const counted = (code: number) => ({
      ...reading(10_000, 1),
      get payload() { looked += 1; return { code } },
    })
    let signals: ExternalEvent[] = [counted(1), counted(1)]
    // The weekly controller makes the wait anew on every tick.
    const met = () => preconditionMet({ ...LATCH }, { ...NOTHING, signals }, NOW)
    expect([met(), met()]).toEqual([false, false])
    signals = [...signals, counted(1)]
    expect([met(), met()]).toEqual([false, false])
    expect(looked).toBe(3)
    signals = [...signals, counted(0), counted(1)]
    expect([met(), met()]).toEqual([true, true])
    expect(looked).toBe(4)
    expect(preconditionMet({ ...LATCH, match: { kind: 'field', field: 'code', equals: 7 } }, { ...NOTHING, signals }, NOW)).toBe(false)
    expect(preconditionMet({ ...LATCH, source: sourceId('ci') }, { ...NOTHING, signals }, NOW)).toBe(false)
  })

  it('answers from the list it is given when that is an earlier or another one', () => {
    const held = reading(20_000, 1), free = reading(10_000, 0)
    expect(preconditionMet(LATCH, world(held, free), NOW)).toBe(true)
    expect(preconditionMet(LATCH, world(held), NOW)).toBe(false)
    expect(preconditionMet(FREE, world(held, free), NOW)).toBe(true)
    expect(preconditionMet(FREE, world(held), NOW)).toBe(false)
  })

  it('blocks the row in runnable, which already holds the moment it is asked', () => {
    const t = task('local-concurrency-measured', { preconditions: [FREE] })
    const room = freeRoom({ kind: 'unknown', why: 'all-stale' }, dollars(0))
    expect(runnable(t, world(reading(180_000, 0)), NO_LOCKS, room, WHEN)).toEqual({
      kind: 'blocked',
      why: 'precondition-unmet',
      precondition: FREE,
    })
    expect(runnable(t, world(reading(30_000, 0)), NO_LOCKS, room, WHEN).kind).toBe('runnable')
  })
})

describe('whether a task may start', () => {
  /**
   * A window whose reset is a day away, so every task here is sized against
   * the remnant and these stay tests of the money rule alone.
   */
  const KNOWN = (n: number): FreeRoom => ({
    kind: 'known',
    dollars: dollars(n),
    until: addTo(NOW, hours(24)),
    afterReset: dollars(29.75),
    toExhaustion: dollars(35.0),
  })

  it('runs when preconditions, lock and room all allow it', () => {
    expect(runnable(task('a'), NOTHING, NO_LOCKS, KNOWN(20), WHEN).kind).toBe('runnable')
  })

  it('requires a PASS verdict from every finished review for after-pass', () => {
    const deploy = task('deploy', { preconditions: [{ kind: 'after-pass', tasks: [GAUNTLET, STYLE] }] })
    const world = { ...NOTHING, finished: [GAUNTLET, STYLE] }
    const check = (verdicts: NonNullable<WorldEvidence['verdicts']>) =>
      runnable(deploy, { ...world, verdicts }, NO_LOCKS, KNOWN(20), WHEN)
    const pass = { task: GAUNTLET, verdict: 'PASS' } as const
    const fail = { task: STYLE, verdict: 'FAIL' } as const
    expect(preconditionMet({ kind: 'after', tasks: [STYLE] }, { ...world, verdicts: [fail] }, NOW)).toBe(true)
    expect(check([pass, fail])).toMatchObject({ kind: 'blocked', detail: expect.stringContaining('FAIL') })
    expect(check([pass])).toMatchObject({ kind: 'blocked', detail: expect.stringContaining('missing verdict') })
    expect(check([pass, { task: STYLE, verdict: 'PASS' }]).kind).toBe('runnable')
  })

  it('is blocked by an unmet precondition before anything else is asked', () => {
    const t = task('a', { preconditions: [{ kind: 'after', tasks: [GAUNTLET] }] })
    const v = runnable(t, NOTHING, NO_LOCKS, KNOWN(0), WHEN)
    expect(v.kind === 'blocked' ? v.why : null).toBe('precondition-unmet')
  })

  it('is blocked by a lock another task holds', () => {
    const t = task('style', { lock: GPU })
    const v = runnable(t, NOTHING, [{ lock: GPU, by: GAUNTLET }], KNOWN(1000), WHEN)
    expect(v.kind === 'blocked' ? v.why : null).toBe('lock-held')
  })

  it('names who holds the lock', () => {
    const t = task('style', { lock: GPU })
    const v = runnable(t, NOTHING, [{ lock: GPU, by: GAUNTLET }], KNOWN(1000), WHEN)
    expect(v.kind === 'blocked' && v.why === 'lock-held' ? v.by : null).toBe(GAUNTLET)
  })

  it('runs when its lock is free', () => {
    const t = task('style', { lock: GPU })
    expect(runnable(t, NOTHING, NO_LOCKS, KNOWN(1000), WHEN).kind).toBe('runnable')
  })

  it('is blocked when the budget exceeds the room', () => {
    const v = runnable(task('a'), NOTHING, NO_LOCKS, KNOWN(3), WHEN)
    expect(v.kind === 'blocked' ? v.why : null).toBe('no-room')
  })

  it('reports the shortfall', () => {
    const v = runnable(task('a'), NOTHING, NO_LOCKS, KNOWN(3), WHEN)
    expect(v.kind === 'blocked' && v.why === 'no-room' ? v.shortfall : null).toBe(11)
  })

  it('runs on exactly enough room', () => {
    expect(runnable(task('a'), NOTHING, NO_LOCKS, KNOWN(14), WHEN).kind).toBe('runnable')
  })

  it('is blocked when the window is full', () => {
    const v = runnable(task('a'), NOTHING, NO_LOCKS, { kind: 'none' }, WHEN)
    expect(v.kind === 'blocked' ? v.why : null).toBe('no-room')
  })

  it('proceeds when the window could not be read at all', () => {
    const room: FreeRoom = { kind: 'unknown', why: 'all-stale' }
    expect(runnable(task('a'), NOTHING, NO_LOCKS, room, WHEN).kind).toBe('runnable')
  })
})

/**
 * 27 August, 01:03. The run had just finished `dread-majesty-opening-cost`,
 * read `wC:p1` at 66% with a reset face of 1:40am, and refused everything —
 * events `000000002799`…`000000002802`, and again every fifteen seconds for
 * thirty-seven minutes. `the-big-3d-read` is the case: $12, sixty minutes,
 * short by $5.35 against room that was thirty-six minutes from becoming $29.75.
 */
describe('headroom knows when the window resets', () => {
  const AT_0103 = instant(1787807016598)
  const RESET_0140 = instant(1787809200000)
  const CUTOFF_0800 = instant(1787832000000)

  /** 66% used, 85% ceiling, $0.35 a point — the figures the run actually held. */
  const THAT_NIGHT: FreeRoom = {
    kind: 'known',
    dollars: dollars(6.65),
    until: RESET_0140,
    afterReset: dollars(29.75),
    toExhaustion: dollars(11.9),
  }

  const BIG_3D_READ = task('the-big-3d-read', { budget: dollars(12), minutes: mins(60) })
  const TONIGHT: When = { now: AT_0103, deadline: CUTOFF_0800 }

  it('is exactly the task the old rule refused', () => {
    // The whole of the old rule: budget against the ceiling remnant. $12 > $6.65,
    // so this reads `no-room` with a $5.35 shortfall — events 000000002813 and
    // 000000002819 in the run's own log.
    expect(BIG_3D_READ.budget > THAT_NIGHT.dollars).toBe(true)
    expect(BIG_3D_READ.budget - THAT_NIGHT.dollars).toBeCloseTo(5.35)
  })

  it('starts the sixty-minute task the old rule refused', () => {
    expect(runnable(BIG_3D_READ, NOTHING, NO_LOCKS, THAT_NIGHT, TONIGHT).kind).toBe('runnable')
  })

  it('sizes it against both windows, pro rata on its own minutes', () => {
    // 36.4 of its 60 minutes fall before the reset, so the window that is
    // ending is asked for 60.6% of the budget and binds at $11.90 / 0.606.
    expect(payingWindow(BIG_3D_READ, THAT_NIGHT, TONIGHT)).toBeCloseTo(19.62, 1)
  })

  it('still refuses a task that runs out before the reset arrives', () => {
    const short = task('a-quick-look', { budget: dollars(12), minutes: mins(20) })
    const v = runnable(short, NOTHING, NO_LOCKS, THAT_NIGHT, TONIGHT)
    expect(v.kind === 'blocked' ? v.why : null).toBe('no-room')
  })

  it('measures a short task against the remnant, not the refill', () => {
    const short = task('a-quick-look', { budget: dollars(12), minutes: mins(20) })
    expect(payingWindow(short, THAT_NIGHT, TONIGHT)).toBeCloseTo(6.65)
  })

  // window fit reads the row's plan; `minutes` stays the backstop.
  it('plans window use from plan minutes while keeping the longer backstop', () => {
    const planned = task('a-planned-look', { budget: dollars(12), minutes: mins(60), planMinutes: mins(20) })
    expect(payingWindow(planned, THAT_NIGHT, TONIGHT)).toBeCloseTo(6.65)
  })

  it('refuses when the lane ends before the reset could pay', () => {
    const cutoffAt0130: When = { now: AT_0103, deadline: instant(1787808600000) }
    const v = runnable(BIG_3D_READ, NOTHING, NO_LOCKS, THAT_NIGHT, cutoffAt0130)
    expect(v.kind === 'blocked' ? v.why : null).toBe('no-room')
  })

  it('projects across a lane with no cutoff at all', () => {
    const noCutoff: When = { now: AT_0103, deadline: null }
    expect(runnable(BIG_3D_READ, NOTHING, NO_LOCKS, THAT_NIGHT, noCutoff).kind).toBe('runnable')
  })

  it('reports a shortfall against the windows that would pay', () => {
    const tooBig = task('bigger', { budget: dollars(40), minutes: mins(60) })
    const v = runnable(tooBig, NOTHING, NO_LOCKS, THAT_NIGHT, TONIGHT)
    expect(v.kind === 'blocked' && v.why === 'no-room' ? v.shortfall : null).toBeCloseTo(
      20.38,
      1,
    )
  })

  it('refuses a long task that would exhaust the ending window on its own share', () => {
    const marathon = task('marathon', { budget: dollars(14), minutes: mins(40) })
    const v = runnable(marathon, NOTHING, NO_LOCKS, THAT_NIGHT, TONIGHT)
    expect(v.kind === 'blocked' ? v.why : null).toBe('no-room')
  })
})
