import type { DaemonSession } from '../src/main.js'
import { runWithExit } from '../src/run-loop.js'
import { expect, it } from 'vitest'
import { exitCode, runExit } from '../src/exit-code.js'

const end = { kind: 'run.ended', outcome: 'finished' } as const
const work = { kind: 'task.started' } as const

it('distinguishes work from an empty lane or only a lane wake', () => {
  expect(runExit([end])).toBe(exitCode.idle)
  for (const prompt of ['midnight-wake', 'noon-wake', 'lane-wake'] as const) {
    const wake = { kind: 'prompt.sent', prompt } as const
    expect(runExit([wake, end])).toBe(exitCode.idle)
    expect(runExit([wake, work, end])).toBe(exitCode.finished)
  }
  expect(runExit([{ kind: 'prompt.sent', prompt: 'first-wake' }, end])).toBe(exitCode.finished)
})

it('reports a run that gave up even when it did no work', () => {
  for (const outcome of ['overran', 'stuck', 'stopped', 'unanswered-escalation:lane-wake'] as const) {
    expect(runExit([{ ...end, outcome }])).toBe(exitCode.unfinished)
  }
  expect(runExit([{ kind: 'task.abandoned' }, end])).toBe(exitCode.unfinished)
  expect(runExit([{ ...end, outcome: 'crashed' }])).toBe(exitCode.fault)
  expect(runExit([])).toBe(exitCode.unfinished)
})

it('honours configured cutoffs and ignores earlier runs', () => {
  for (const outcome of ['deadline-passed', 'lane-ended'] as const) {
    expect(runExit([work, { ...end, outcome }])).toBe(exitCode.finished)
  }
  expect(runExit([work, end, { kind: 'run.claimed' }, end])).toBe(exitCode.idle)
})

it('counts a signal only before the current end', () => {
  expect(runExit([end], 'SIGTERM')).toBe(0)
  expect(runExit([end, { kind: 'run.claimed' }], 'SIGINT')).toBe(exitCode.killed)
  expect(runExit([work], 'SIGTERM')).toBe(exitCode.killed)
})

it('reports a poll fault and releases the session', async () => {
  let closed = false
  const session = {
    readInputs: async () => { throw new Error('input failed') },
    haltMerging: () => {},
    close: async () => { closed = true },
  } as unknown as DaemonSession
  expect(await runWithExit(session)).toEqual({ end: 'failed', code: exitCode.fault })
  expect(closed).toBe(true)
})
