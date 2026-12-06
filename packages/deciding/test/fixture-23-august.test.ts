import { describe, expect, it } from 'vitest'

import {
  ABANDONED,
  CHECKPOINT_1,
  CHECKPOINT_2,
  CHECKPOINT_3,
  CHECKPOINT_4,
  CHECKPOINT_5,
  FACE_FIVE_AM,
  FACE_MIDNIGHT,
  GAUNTLET,
  ZONE,
} from './fixtures/2026-08-23.js'
import { CP1, CP2, CP3, CP4, CP5 } from './fixtures/expected-2026-08-23.js'
import { completionOf, decide, headroom, recapDataFor, resolveFace } from './fixtures/bind.js'

describe('checkpoint 1 — 01:07:30, the gauntlet holds the gpu lock', () => {
  it('starts no task', () => {
    const out = decide(CHECKPOINT_1.state, CHECKPOINT_1.now)
    expect(out.commands.filter((c) => c.kind === 'start-task')).toHaveLength(CP1.startTaskCount)
  })

  it('records one refusal', () => {
    const out = decide(CHECKPOINT_1.state, CHECKPOINT_1.now)
    expect(out.events.map((e) => e.kind)).toEqual(CP1.noRoomEventKinds)
  })

  it('names the task it refused', () => {
    const out = decide(CHECKPOINT_1.state, CHECKPOINT_1.now)
    expect(out.events.map((e) => String(e.task))).toEqual([CP1.noRoomTask])
  })
})

describe('checkpoint 2 — 02:02:46, the refusal is correct', () => {
  it('resolves the reset face to this morning', () => {
    expect(resolveFace(FACE_FIVE_AM, CHECKPOINT_2.now, ZONE)).toBe(CP2.resolvedFaceAt)
  })

  it('reads the window as full', () => {
    const h = headroom(
      CHECKPOINT_2.state.readings,
      CHECKPOINT_2.state.rate,
      CHECKPOINT_2.now,
      ZONE,
    )
    expect(h.kind).toBe(CP2.headroomKind)
  })

  it('holds until the reset', () => {
    const h = headroom(
      CHECKPOINT_2.state.readings,
      CHECKPOINT_2.state.rate,
      CHECKPOINT_2.now,
      ZONE,
    )
    expect(h.kind === 'full' ? h.until : null).toBe(CP2.holdUntil)
  })

  it('starts nothing', () => {
    const out = decide(CHECKPOINT_2.state, CHECKPOINT_2.now)
    expect(out.commands.some((c) => c.kind === 'start-task')).toBe(CP2.emitsStartTask)
  })

  it('emits a hold', () => {
    const out = decide(CHECKPOINT_2.state, CHECKPOINT_2.now)
    expect(out.commands.some((c) => c.kind === 'hold-until')).toBe(CP2.emitsHoldUntil)
  })

  it('holds until the reset instant', () => {
    const out = decide(CHECKPOINT_2.state, CHECKPOINT_2.now)
    expect(out.commands.find((c) => c.kind === 'hold-until')?.at).toBe(CP2.holdUntil)
  })

  it('wakes her', () => {
    const out = decide(CHECKPOINT_2.state, CHECKPOINT_2.now)
    expect(out.commands.some((c) => c.kind === 'wake')).toBe(CP2.emitsWake)
  })

  it('wakes her with window-exhausted', () => {
    const out = decide(CHECKPOINT_2.state, CHECKPOINT_2.now)
    expect(out.commands.find((c) => c.kind === 'wake')?.prompt).toBe(CP2.promptKind)
  })
})

describe('checkpoint 3 — 05:02:00, the one that decides M1', () => {
  it('resolves midnight to the following one', () => {
    expect(resolveFace(FACE_MIDNIGHT, CHECKPOINT_3.now, ZONE)).toBe(CP3.resolvedFaceAt)
  })

  it('discards the reading and answers unknown', () => {
    const h = headroom(
      CHECKPOINT_3.state.readings,
      CHECKPOINT_3.state.rate,
      CHECKPOINT_3.now,
      ZONE,
    )
    expect(h.kind).toBe(CP3.headroomKind)
  })

  it('says why it is unknown', () => {
    const h = headroom(
      CHECKPOINT_3.state.readings,
      CHECKPOINT_3.state.rate,
      CHECKPOINT_3.now,
      ZONE,
    )
    expect(h.kind === 'unknown' ? h.why : null).toBe(CP3.headroomWhy)
  })

  it('starts the task that was lost', () => {
    const out = decide(CHECKPOINT_3.state, CHECKPOINT_3.now)
    expect(
      out.commands.filter((c) => c.kind === 'start-task').map((c) => String(c.task)),
    ).toEqual(CP3.startTaskIds)
  })

  it('calls the gauntlet finished', () => {
    const c = completionOf(
      GAUNTLET,
      CHECKPOINT_3.state.sentinels,
      CHECKPOINT_3.state,
      CHECKPOINT_3.now,
    )
    expect(c.kind).toBe(CP3.gauntletCompletionKind)
  })

  it('requeues no gauntlet', () => {
    const out = decide(CHECKPOINT_3.state, CHECKPOINT_3.now)
    const requeued = out.commands
      .filter((c) => c.kind === 'requeue')
      .flatMap((c) => c.tasks.map((t) => String(t)))
    expect(requeued.includes(String(GAUNTLET))).toBe(CP3.gauntletRequeued)
  })

  it('counts twelve that need him', () => {
    const recap = recapDataFor(CHECKPOINT_3.state, CHECKPOINT_3.now)
    expect(recap.counts.needsHim).toBe(CP3.needsHim)
  })

  it('waits on twelve', () => {
    const recap = recapDataFor(CHECKPOINT_3.state, CHECKPOINT_3.now)
    expect(recap.waiting).toHaveLength(CP3.waitingLength)
  })
})

describe('checkpoint 4 — 11:08:14, four panes, every reading stale', () => {
  it('resolves the painted midnight past the horizon', () => {
    expect(resolveFace(FACE_MIDNIGHT, CHECKPOINT_4.now, ZONE)).toBe(CP4.resolvedMidnightAt)
  })

  it('resolves the painted five past the horizon', () => {
    expect(resolveFace(FACE_FIVE_AM, CHECKPOINT_4.now, ZONE)).toBe(CP4.resolvedFiveAmAt)
  })

  it('discards all four readings', () => {
    const h = headroom(
      CHECKPOINT_4.state.readings,
      CHECKPOINT_4.state.rate,
      CHECKPOINT_4.now,
      ZONE,
    )
    expect(h.kind).toBe(CP4.headroomKind)
  })

  it('says why it is unknown', () => {
    const h = headroom(
      CHECKPOINT_4.state.readings,
      CHECKPOINT_4.state.rate,
      CHECKPOINT_4.now,
      ZONE,
    )
    expect(h.kind === 'unknown' ? h.why : null).toBe(CP4.headroomWhy)
  })

  it('proceeds rather than holding', () => {
    const out = decide(CHECKPOINT_4.state, CHECKPOINT_4.now)
    expect(out.commands.some((c) => c.kind === 'hold-until')).toBe(CP4.emitsHoldUntil)
  })
})

describe('checkpoint 5 — a constructed abandoned task', () => {
  it('abandons it', () => {
    const c = completionOf(
      ABANDONED,
      CHECKPOINT_5.state.sentinels,
      CHECKPOINT_5.state,
      CHECKPOINT_5.now,
    )
    expect(c.kind).toBe(CP5.completionKind)
  })

  it('names the last signal seen', () => {
    const c = completionOf(
      ABANDONED,
      CHECKPOINT_5.state.sentinels,
      CHECKPOINT_5.state,
      CHECKPOINT_5.now,
    )
    expect(c.kind === 'abandoned' ? c.lastSignal.kind : null).toBe(CP5.lastSignalKind)
  })

  it('stamps the last signal', () => {
    const c = completionOf(
      ABANDONED,
      CHECKPOINT_5.state.sentinels,
      CHECKPOINT_5.state,
      CHECKPOINT_5.now,
    )
    expect(c.kind === 'abandoned' ? c.lastSignal.at : null).toBe(CP5.lastSignalAt)
  })

  it('requeues it silently nowhere', () => {
    const out = decide(CHECKPOINT_5.state, CHECKPOINT_5.now)
    const requeued = out.commands
      .filter((c) => c.kind === 'requeue')
      .flatMap((c) => c.tasks.map((t) => String(t)))
    expect(requeued.includes(String(ABANDONED))).toBe(CP5.abandonedRequeued)
  })
})
