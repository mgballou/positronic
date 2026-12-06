import { expect, it } from 'vitest'
import { effectiveCaps, schedulerCapacity } from '../src/scheduler-caps.js'
import { SchedulerCapsSchema } from '../../records/src/scheduler-policy.js'

const caps = SchedulerCapsSchema.parse({})
const seat = (pool: string) => ({ pool, lock: null })

it('enforces five overall, two Claude, two Codex, and one agy across overlapping runs', () => {
  const active = ['claude', 'claude', 'codex', 'codex', 'agy'].map(seat)
  expect(schedulerCapacity(caps, active, seat('codex'))).toBe('total-cap')
  for (const [pool, count] of [['claude', 2], ['codex', 2], ['agy', 1]] as const) {
    expect(schedulerCapacity(caps, Array.from({ length: count }, () => seat(pool)), seat(pool))).toBe('pool-cap')
    expect(schedulerCapacity(caps, Array.from({ length: count - 1 }, () => seat(pool)), seat(pool))).toBeNull()
  }
  expect(schedulerCapacity(caps, [], seat('unknown'))).toBe('pool-not-configured')
})

it('lets an explicit row exception override a run exception, keeping unspecified caps', () => {
  const run = { reason: 'approved run', total: 6, pools: { codex: 3 } }
  const row = { reason: 'approved row', total: 7, pools: { claude: 4 } }
  expect(effectiveCaps(caps, run, row)).toEqual({ total: 7, pools: { claude: 4, codex: 3, agy: 1 } })
  expect(schedulerCapacity(effectiveCaps(caps, run), [seat('codex'), seat('codex')], seat('codex'))).toBeNull()
})

it('keeps working directories and named locks exclusive across runs', () => {
  expect(schedulerCapacity(caps, [{ pool: 'codex', lock: 'repo' }], { pool: 'claude', lock: 'repo' })).toBe('row-lock')
  expect(schedulerCapacity(caps, [{ pool: 'codex', lock: null, cwd: '/repo' }], { pool: 'claude', lock: null, cwd: '/repo' })).toBe('working-directory-busy')
})

it('excludes heavy-local work across pools even with cap exceptions, while ordinary work still fits', () => {
  const active = [{ ...seat('claude'), resource: 'heavy-local' as const }]
  const expanded = effectiveCaps(caps, { reason: 'approved seats', total: 99, pools: { codex: 99 } })
  expect(schedulerCapacity(expanded, active, { ...seat('codex'), resource: 'heavy-local' as const })).toBe('resource-busy:heavy-local')
  expect(schedulerCapacity(expanded, [{ ...seat('codex'), resource: 'heavy-local' as const }], active[0]!)).toBe('resource-busy:heavy-local')
  expect(schedulerCapacity(caps, active, { ...seat('codex'), resource: undefined })).toBeNull()
  expect(schedulerCapacity(caps, [], { ...seat('codex'), resource: 'heavy-local' as const })).toBeNull()
})
