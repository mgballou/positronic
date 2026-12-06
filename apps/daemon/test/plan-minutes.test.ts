/**
 * A queue row may carry `planMinutes` beside `minutes`.
 * The plan reaches the task the core receives, and an amend can set it or take
 * it off; `minutes` stays the backstop either way.
 */
import { expect, it } from 'vitest'
import type { RunSeed } from '../../../packages/deciding/src/index.js'
import { EMPTY_RUN_STATE, costPerPoint, decide, instant, mins, percent, zone } from '../../../packages/deciding/src/index.js'

import { ControlFileSchema, QueueRowSchema } from '../../../packages/records/src/index.js'
import { patchFrom, taskFrom } from '../src/inputs.js'

const row = {
  id: 'planned-row',
  budget: 7,
  minutes: 240,
  planMinutes: 45,
  lock: null,
  brief: 'queue/briefs/x.md',
}

it('carries a row plan into the task the core receives', () => {
  const task = taskFrom(QueueRowSchema.parse(row))
  expect(task).toMatchObject({ minutes: mins(240), planMinutes: mins(45) })
})

it('leaves the plan off a row that gives none', () => {
  const bare: Record<string, unknown> = { ...row }
  delete bare.planMinutes
  expect(taskFrom(QueueRowSchema.parse(bare))).not.toHaveProperty('planMinutes')
})

it('refuses a plan that is not a positive number', () => {
  expect(QueueRowSchema.safeParse({ ...row, planMinutes: 0 }).success).toBe(false)
})

const amend = (patch: Record<string, unknown>) => {
  const file = ControlFileSchema.parse({
    kind: 'amend',
    runId: 'plan-run',
    task: 'planned-row',
    patch,
    origin: { kind: 'agent', session: 's-1' },
  })
  if (file.kind !== 'amend') throw new Error('not an amend')
  return patchFrom(file.patch)
}

it('carries a plan on an amend, and null takes it off', () => {
  expect(amend({ planMinutes: 30 })).toEqual({ planMinutes: mins(30) })
  expect(amend({ planMinutes: null })).toEqual({ planMinutes: null })
  expect(amend({ budget: 3 })).not.toHaveProperty('planMinutes')
})


it('refuses a loaded 45-minute plan when only 30 minutes remain', () => {
  const seed: RunSeed = { zone: zone('America/New_York'), rate: costPerPoint(0.39), ceiling: percent(85), deadline: null, concurrency: 3, idleSpan: mins(20), refill: false, recapWait: mins(10) }
  const now = instant(1_787_461_650_000)
  const state = { ...EMPTY_RUN_STATE(seed), phase: 'dispatching' as const, queue: [taskFrom(QueueRowSchema.parse(row))], deadline: instant(now + mins(30)), readings: [] }
  const result = decide(state, now)
  expect(result.commands.filter(command => command.kind === 'start-task')).toEqual([])
  expect(result.events).toContainEqual(expect.objectContaining({ kind: 'run.no_room', why: 'past-the-deadline' }))
  const roomy = decide({ ...state, deadline: instant(now + mins(60)) }, now)
  expect(roomy.commands).toContainEqual({ kind: 'start-task', task: row.id })
})
