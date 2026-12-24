import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { ReadModelV3, instanceStatus } from '../src/read-model.js'
import { costPerPoint, mins, percent, zone } from '../src/primitives.js'
import { formatStatusLine } from '../../../renderers/statusline/format.js'

const fixture = () => ReadModelV3.parse(JSON.parse(readFileSync(new URL('../src/read-model-v3.sample.json', import.meta.url), 'utf8')))

it('accepts the sample through the closed schema used to generate the JSON contract', () => {
  expect(fixture().runs[0]?.title).toBe('Review')
})

it('fits the selected percent and active count at 40 columns, including stale refreshes', () => {
  const model = fixture()
  model.runs[0]!.title = 'A lengthy title that would hide everything else'
  const line = formatStatusLine(model, 40, true)
  expect(line.length).toBeLessThanOrEqual(40)
  for (const field of ['stale', 'idle', '1', '0%']) expect(line).toContain(field)
  model.pools[0]!.freshness = 'stale'
  expect(formatStatusLine(model, 80)).toContain('stale')
})

it('honours unknown pointers and keeps real zeros', () => {
  const model = fixture()
  model.handoffSummary.activeCount = 0
  model.unrecorded.push('/runs/0/title', '/pools/0/percent')
  const line = formatStatusLine(model, 100)
  expect(line).toContain('unknown')
  expect(line).toContain('0 handoffs')
  expect(line).not.toMatch(/Review|0%/)
  expect(formatStatusLine({}, 100)).not.toMatch(/0|undefined|null/)
})

it('keeps the measured amount, whole, reset and forecast as a reading ages', () => {
  const seed = { zone: zone('UTC'), rate: costPerPoint(1), ceiling: percent(90), deadline: null,
    concurrency: 1, idleSpan: mins(10), refill: false, recapWait: mins(10) }
  const budget = {
    billingKind: 'credits' as const, amount: 100, unit: 'credits', maxReadingAgeMs: 5,
    period: { startsAt: 0, endsAt: 100 }, resetRule: { previousResetAt: 0, nextResetAt: 100 },
    readings: [{ at: 50, amount: 20, unit: 'credits', source: 'measured' as const }],
  }
  const settings = { seed, integrations: [{ name: 'meter', harness: 'codex', budget }], lanes: [], harnesses: [] }
  const model = instanceStatus(settings, [], [], [], 56)
  expect(model.pools).toMatchObject([{ id: 'meter', amount: 20, whole: 100, remaining: 80, unit: 'credits',
    percent: 20, readAt: 50, resetAt: 100, freshness: 'stale', projectedPct: 40 }])
  expect(formatStatusLine(model, 80)).toContain('20/100 credits')
})
