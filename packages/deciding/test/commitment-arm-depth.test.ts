import { describe, expect, it, vi } from 'vitest'

import {
  armAdaptersFor,
  armHasRoom,
  capabilitiesFromAdapter,
  modelForAgent,
  readingIsCompatible,
  spentPct,
  staticArmAdapter,
} from '../src/arm.js'
import type { ArmReading } from '../src/arm.js'
import { runnerSpend } from '../src/calibrate.js'
import { freeRoom, payingWindow, remainingCommitment, runnable } from '../src/commitment.js'
import type { FreeRoom, When } from '../src/commitment.js'
import type { ArmConfig } from '../src/config.js'
import type { Headroom } from '../src/headroom.js'
import { dollars, instant, mins, paneId, taskId } from '../src/primitives.js'
import type { Task } from '../src/queue.js'

const NOW = instant(1_787_807_016_598)
const RESET = instant(NOW + 60 * 60 * 1000)
const WHEN: When = { now: NOW, deadline: null }

const task = (id: string, over: Partial<Task> = {}): Task => ({
  id: taskId(id),
  budget: dollars(14),
  minutes: mins(120),
  lock: null,
  brief: 'queue/briefs/x.md',
  ...over,
})

const arm: ArmConfig = {
  adapter: 'static',
  meter: {
    kind: 'http',
    endpoint: 'https://example.test/usage',
    credential: 'TEST_KEY',
  },
  quota: { unit: 'usd', amount: 100 },
  window: { kind: 'calendar-month', day: 1, at: '00:00', zone: 'UTC' },
  throttle: { spendPct: 80 },
}

const reading: ArmReading = {
  unit: 'usd',
  spent: 40,
  quota: 100,
  windowStartedAt: instant(Number(NOW) - 24 * 60 * 60 * 1000),
  nextResetAt: RESET,
  readAt: instant(Number(NOW) - 1),
  source: 'test',
}

describe('commitment and available room', () => {
  it('keeps the whole budget reserved until a runner spend can be measured', () => {
    const spend = runnerSpend('codex', NOW)
    expect(spend).not.toBeNull()
    expect(remainingCommitment([{ task: task('running', { budget: dollars(40) }) }], () => spend!))
      .toBe(40)
  })

  it('releases only the measured portion of a running task budget', () => {
    const running = [{ task: task('running', { budget: dollars(40) }) }]
    expect(
      remainingCommitment(running, () => ({
        kind: 'measured',
        dollars: dollars(12),
        from: 'transcript',
        at: NOW,
      })),
    ).toBe(28)
  })

  it('does not reserve a legacy runner-dollar reading twice', () => {
    const legacyRunnerSpend = {
      kind: 'measured' as const,
      dollars: dollars(0),
      from: 'runner' as const,
      runner: 'codex' as const,
      at: NOW,
    }
    expect(
      remainingCommitment(
        [{ task: task('legacy-runner', { budget: dollars(40) }) }],
        () => legacyRunnerSpend,
      ),
    ).toBe(0)
  })

  it('carries the commitment out of current, next-window, and exhaustion room', () => {
    const headroom: Headroom = {
      kind: 'room',
      dollars: dollars(20),
      until: RESET,
      from: paneId('wG:p1'),
      afterReset: dollars(30),
      toExhaustion: dollars(16),
    }
    expect(freeRoom(headroom, dollars(5))).toEqual({
      kind: 'known',
      dollars: dollars(15),
      until: RESET,
      afterReset: dollars(25),
      toExhaustion: dollars(11),
    })
  })

  it('pays the current window for work that finishes before reset', () => {
    const room: FreeRoom = {
      kind: 'known',
      dollars: dollars(18),
      until: RESET,
      afterReset: dollars(30),
      toExhaustion: dollars(10),
    }
    expect(payingWindow(task('short', { minutes: mins(30) }), room, WHEN)).toBe(18)
  })

  it('returns no paying room when the reading is unknown or the window is full', () => {
    expect(payingWindow(task('a'), { kind: 'unknown', why: 'no-panes' }, WHEN)).toBe(0)
    expect(payingWindow(task('a'), { kind: 'none' }, WHEN)).toBe(0)
  })

  it('blocks a task when the remaining budget is broken by its requested budget', () => {
    const room: FreeRoom = {
      kind: 'known',
      dollars: dollars(2),
      until: RESET,
      afterReset: dollars(30),
      toExhaustion: dollars(2),
    }
    expect(runnable(task('too-large'), { finished: [], paths: [], signals: [] }, [], room, WHEN))
      .toEqual({ kind: 'blocked', why: 'no-room', shortfall: dollars(10) })
  })
})

describe('arm reading boundaries', () => {
  it('refuses readings from the future, readings with a different unit, and expired windows', () => {
    expect(readingIsCompatible({ ...reading, readAt: instant(Number(NOW) + 1) }, 'usd', NOW)).toBe(
      false,
    )
    expect(readingIsCompatible(reading, 'aic', NOW)).toBe(false)
    expect(readingIsCompatible({ ...reading, nextResetAt: NOW }, 'usd', NOW)).toBe(false)
    expect(readingIsCompatible({ ...reading, nextResetAt: null }, 'usd', NOW)).toBe(true)
    expect(readingIsCompatible(null, 'usd', NOW)).toBe(false)
  })

  it('returns no percentage for missing spend, missing quota, and a nonpositive quota', () => {
    expect(spentPct({ ...reading, spent: null })).toBeNull()
    expect(spentPct({ ...reading, quota: null })).toBeNull()
    expect(spentPct({ ...reading, quota: 0 })).toBeNull()
  })

  it('allows seat readings and unknown quota amounts, and refuses over-throttle spend', () => {
    expect(armHasRoom({ ...reading, unit: 'seat', spent: null }, 80, NOW, 'seat')).toBe(true)
    expect(armHasRoom({ ...reading, quota: null }, 80, NOW, 'usd')).toBe(true)
    expect(armHasRoom({ ...reading, spent: null }, 80, NOW, 'usd')).toBe(false)
    expect(armHasRoom({ ...reading, spent: 80 }, 80, NOW, 'usd')).toBe(false)
    expect(armHasRoom(null, 80, NOW, 'usd')).toBe(false)
  })

  it('resolves direct models and returns null when role information is unavailable', () => {
    expect(modelForAgent({ model: 'chosen' }, null)).toBe('chosen')
    expect(modelForAgent({}, [{ id: 'm', roles: ['strong'] }])).toBeNull()
    expect(modelForAgent({ role: 'strong' }, null)).toBeNull()
  })

  it('returns no configured adapters for an omitted arms map', () => {
    expect(armAdaptersFor(undefined)).toEqual({})
  })

  it('lets a static adapter expose declared capabilities and refuses to start a runner', async () => {
    const adapter = staticArmAdapter({
      ...arm,
      capabilities: [{ id: 'model', roles: ['strong'], blocked: false }],
    })
    await expect(adapter.read({ now: NOW })).resolves.toBeNull()
    expect(await capabilitiesFromAdapter(adapter, NOW)).toEqual([
      { id: 'model', roles: ['strong'], blocked: false },
    ])
    await expect(adapter.start({ model: 'model', cwd: '/tmp', args: [] })).rejects.toThrow(
      'a static arm starts nothing',
    )
  })

  it('uses dynamic discovery when an adapter supplies it', async () => {
    const discover = vi.fn(async ({ now }: { readonly now: typeof NOW }) => {
      expect(now).toBe(NOW)
      return [{ id: 'discovered', roles: ['strong'] }]
    })
    await expect(
      capabilitiesFromAdapter(
        {
          read: async () => reading,
          discover,
          start: async () => ({ runner: 'fake' }),
        },
        NOW,
      ),
    ).resolves.toEqual([{ id: 'discovered', roles: ['strong'] }])
    expect(discover).toHaveBeenCalledOnce()
  })
})
