import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { ReadModelV3, instanceStatus, statusLog } from '../src/read-model.js'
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
  model.handoffSummary.activeCount = 2
  expect(formatStatusLine(model, 80)).toContain('2 handoffs')
  model.stale = true
  expect(formatStatusLine(model, 80)).toContain('stale')
  model.stale = false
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

const now = 2_000_000
const seed = {
  zone: zone('UTC'), rate: costPerPoint(1), ceiling: percent(90), deadline: null,
  concurrency: 1, idleSpan: mins(10), refill: false, recapWait: mins(10),
  pools: {
    claude: { concurrency: 1, budget: { shape: 'window' as const, ceilingPct: percent(80) } },
    codex: { concurrency: 1, budget: { shape: 'window' as const, ceilingPct: percent(80) } },
    child: { concurrency: 1, parent: 'codex' },
  },
}
const settings = { seed, integrations: [], lanes: [{ name: 'review', pool: 'codex' }], harnesses: [] }
const claim = { kind: 'run.claimed', runId: 'review', lane: 'review', title: 'Review' }
const reading = (pool: string, percent: number, at = now - 100) =>
  ({ kind: 'pool.budget_read', pool, reading: { shape: 'window', percent }, at })
const pane = (source: string, percent: number, resetAt: number, readAt = now - 100) =>
  ({ kind: 'reading', source, percent, readAt, resetAt, resetFace: '1:00am', paneState: 'working' })
const log = (...events: Record<string, unknown>[]) => statusLog(
  events.map((event, i) => JSON.stringify({ id: 'event-' + i, at: now - 200 + i, ...event })),
  seed, now,
)
const poolsOf = (...logs: ReturnType<typeof log>[]) => instanceStatus(settings, logs, [], [], now).pools

it.each([false, true])('keeps the highest current working pane and its reset (reversed=%s)', reverse => {
  const readings = [pane('low', 20, now + 2_000), pane('high', 95, now + 3_000)]
  if (reverse) readings.reverse()
  const current = log(claim, { kind: 'window.read', readings })
  expect(poolsOf(current)).toContainEqual(expect.objectContaining({
    id: 'claude', percent: 95, readAt: now - 100, resetAt: now + 3_000, freshness: 'fresh',
  }))
})

it('prefers current panes to a stale recorded pool reading from an ended log', () => {
  const current = log(claim, { kind: 'window.read', readings: [pane('high', 95, now + 3_000)] })
  const ended = log(claim, reading('claude', 4, now - mins(20)), { kind: 'run.ended' })
  expect(poolsOf(ended, current)).toContainEqual(expect.objectContaining({
    id: 'claude', percent: 95, readAt: now - 100, resetAt: now + 3_000, freshness: 'fresh',
  }))
})

it.each([false, true])('shows the family hold and only a known reset (guessed=%s)', guessed => {
  const limit = {
    kind: 'task.limited', task: 'row', pane: 'w1:p1', pool: 'child', detail: 'limit', at: now - 50,
    resets: now + 1_000, until: now + 2_000, ...(guessed ? { guessed: true } : {}),
  }
  const measured = reading('codex', 20)
  expect(poolsOf(log(claim, measured, limit))).toContainEqual(expect.objectContaining({
    id: 'codex', percent: 20, freshness: 'stale', held: guessed ? 'usage-limit-retry' : 'usage-limit',
    resetAt: guessed ? null : now + 1_000,
  }))
  expect(poolsOf(log(claim, measured, limit, {
    kind: 'task.limit_lifted', task: 'row', pool: 'child', at: now - 25,
  }))).toContainEqual(expect.objectContaining({ id: 'codex', held: null, resetAt: null }))
})

it('keeps current working panes ahead of expired and idle panes', () => {
  const readings = [
    pane('expired', 98, now - 1),
    { ...pane('idle', 97, now + 500), paneState: 'idle' },
    pane('working', 20, now + 2_000, now - 150),
  ]
  expect(poolsOf(log(claim, { kind: 'window.read', readings }))).toContainEqual(expect.objectContaining({
    id: 'claude', percent: 20, resetAt: now + 2_000, readAt: now - 150, freshness: 'fresh',
  }))
})

it('prefers the display lane pool and preserves its separate billing reading', () => {
  const model = instanceStatus({
    ...settings,
    integrations: [{
      name: 'codex', harness: 'codex', budget: {
        billingKind: 'credits', amount: 100, unit: 'credits', maxReadingAgeMs: 5,
        period: { startsAt: now - 50, endsAt: now + 50 },
        resetRule: { previousResetAt: now - 50, nextResetAt: now + 50 },
        readings: [{ at: now - 10, amount: 20, unit: 'credits', source: 'measured' }],
      },
    }],
  }, [log(claim, reading('claude', 95), reading('codex', 30))], [], [], now)
  expect(model).toMatchObject({
    displayBudgetPoolId: 'codex', displayBudgetPoolReason: 'display run lane',
    pools: [{ id: 'child' }, { id: 'claude' }, {
      id: 'codex', percent: 30, freshness: 'fresh', amount: 20, amountFreshness: 'stale', projectedPct: 50,
    }],
  })
})

it('filters out pre-limit evidence before preferring the highest pane', () => {
  const endedHold = {
    kind: 'task.limited', task: 'row', pane: 'w1:p1', pool: 'claude',
    detail: 'limit', at: now - 150, resets: now - 110, until: now - 100,
  }
  const readings = [pane('previous-window', 95, now + 2_000, now - 125), pane('new-window', 20, now + 3_000, now - 50)]
  expect(poolsOf(log(claim, endedHold, { kind: 'window.read', readings }))).toContainEqual(expect.objectContaining({
    id: 'claude', percent: 20, readAt: now - 50, resetAt: now + 3_000, freshness: 'fresh', held: null,
  }))
})

const HOUR = mins(60)
const clock = 100 * HOUR
/** A pane read `ago` minutes back, in the window that resets at `resetAt`: in two hours unless told. */
const paneAt = (paneState: 'working' | 'idle' | 'done', percent: number, ago: number, resetAt = clock + 2 * HOUR) => {
  const at = clock - mins(ago)
  return { kind: 'window.read', at, readings: [{ ...pane('w1:p1', percent, resetAt, at), paneState }] }
}
const poolAt = (percent: number, ago: number, held?: string) => {
  const event = reading('claude', percent, clock - mins(ago))
  return { ...event, reading: { ...event.reading, ...(held ? { held } : {}) } }
}
it.each([
  // A live run's fresh reading wins, whatever an ended run read later.
  ['a live working pane against a later idle one', [paneAt('working', 60, 3)], [paneAt('idle', 30, 2)], 60, 'fresh'],
  ['a live pane its own later pool reading agrees with', [paneAt('working', 70, 10), poolAt(70, 1)], [poolAt(60, 5)], 70, 'fresh'],
  ['a live working pane against a later pool reading', [paneAt('working', 60, 3)], [poolAt(70, 2)], 60, 'fresh'],
  ['a live pool reading against a later one', [poolAt(20, 10)], [poolAt(70, 1)], 20, 'fresh'],
  ['a live pool reading against a later working pane', [poolAt(20, 10)], [paneAt('working', 70, 1)], 20, 'fresh'],
  ['a live idle pane against a later lower one', [paneAt('idle', 40, 3)], [paneAt('working', 30, 2)], 40, 'fresh'],
  // An ended run fills in when the live run has no fresh reading.
  ['no live reading', [], [paneAt('idle', 30, 2)], 30, 'fresh'],
  ['an old live pool reading against a fresh one', [poolAt(20, 60)], [poolAt(70, 5)], 70, 'fresh'],
  ['an old live pane against a fresh higher idle one', [paneAt('working', 60, 20)], [paneAt('idle', 75, 2)], 75, 'fresh'],
  ['an old live pool reading against a later old one', [poolAt(20, 60)], [poolAt(70, 30)], 70, 'stale'],
  ['a later old live pool reading', [poolAt(20, 30)], [poolAt(70, 60)], 20, 'stale'],
  // An idle pane below what was measured in the same window repeats an older figure.
  ['an old live working pane against a fresh lower idle one', [paneAt('working', 60, 20)], [paneAt('idle', 30, 2)], 60, 'stale'],
  ['an old live working pane against a later old idle one', [paneAt('working', 60, 21)], [paneAt('idle', 30, 20)], 60, 'stale'],
  ['an old live five-hour reading against a fresh lower done pane', [poolAt(60, 20, 'five-hour')], [paneAt('done', 30, 2)], 60, 'stale'],
  ['an old reading with no window against a fresh lower done pane', [poolAt(60, 20)], [paneAt('done', 30, 2)], 30, 'fresh'],
  ['a live idle pane against an earlier higher working one', [paneAt('idle', 30, 2)], [paneAt('working', 60, 3)], 60, 'fresh'],
  // Neither another idle pane, an earlier window nor a weekly figure says that.
  ['a live idle pane against an earlier higher idle one', [paneAt('idle', 40, 2)], [paneAt('idle', 60, 3)], 40, 'fresh'],
  ['an idle pane in a window opened since', [paneAt('working', 60, 20)], [paneAt('idle', 5, 2, clock + 5 * HOUR - mins(10))], 5, 'fresh'],
  ['an idle pane against a weekly figure', [poolAt(60, 20, 'week')], [paneAt('idle', 30, 2)], 30, 'fresh'],
] as const)('picks between live and ended runs: %s', (_case, live, ended, shown, freshness) => {
  const running = log({ ...claim, at: 1 }, ...live)
  const over = log({ ...claim, at: 1 }, ...ended, { kind: 'run.ended', at: clock })
  for (const logs of [[running, over], [over, running]]) {
    expect(instanceStatus(settings, logs, [], [], clock).pools).toContainEqual(
      expect.objectContaining({ id: 'claude', percent: shown, freshness }))
  }
})

it('keeps an idle pane read after a usage hold ended, below a figure from before it', () => {
  const hold = { kind: 'task.limited', task: 'row', pane: 'w1:p1', pool: 'claude', detail: 'limit',
    at: clock - mins(20), resets: clock - mins(11), until: clock - mins(10) }
  const running = log({ ...claim, at: 1 }, paneAt('working', 95, 21), hold)
  const over = log({ ...claim, at: 1 }, paneAt('idle', 20, 2), { kind: 'run.ended', at: clock })
  expect(instanceStatus(settings, [running, over], [], [], clock).pools).toContainEqual(
    expect.objectContaining({ id: 'claude', percent: 20, freshness: 'fresh' }))
})

const account = { readAt: now, planType: 'pro', windows: [{ minutes: 300, percent: 5, resetsAt: now }], resetCredits: null }
const limited = { kind: 'task.limited', task: 'row', pool: 'codex', resets: now + 1, until: now + 1 }
it.each<Record<string, unknown>>([
  { kind: 'pool.budget_read', pool: 'codex', reading: { shape: 'window', percent: 'oops' } },
  { kind: 'pool.budget_read', pool: 'codex', reading: { shape: 'window', percent: 1, held: 5 } },
  { kind: 'pool.budget_read', pool: 'codex', reading: { shape: 'window', percent: 1, paceGap: 'oops' } },
  { kind: 'pool.budget_read', pool: 'codex', reading: { shape: 'pie' } },
  { kind: 'pool.budget_read', pool: 7, reading: { shape: 'window', percent: 1 } },
  { ...reading('codex', 1), at: 'noon' },
  { kind: 'window.read', readings: 'oops' },
  { kind: 'window.read', readings: [{ ...pane('w1:p1', 1, now + 1), percent: 'oops' }] },
  { kind: 'window.read', readings: [{ ...pane('w1:p1', 1, now + 1), weekPercent: 'oops' }] },
  { kind: 'window.read', readings: [{ ...pane('w1:p1', 1, now + 1), readAt: 1e300 }] },
  { kind: 'week.read', from: 'w1:p1', percent: 'oops' },
  { kind: 'week.reissued', from: 'w1:p1', percent: 1, resetAt: 'oops' },
  { kind: 'codex.account_read', account: { ...account, windows: [{ minutes: 300, percent: 5, resetsAt: 1e300 }] } },
  { kind: 'codex.account_read', account: { ...account, resetCredits: 'oops' } },
  { kind: 'codex.account_read', account, replaceLimits: { pools: 'codex', until: now } },
  { ...limited, pool: 7 },
  { ...limited, resets: 'oops' },
  { kind: 'task.limit_lifted', task: 'row', pool: 'codex', at: 'noon' },
  { kind: 'block.held', task: 'row', pane: 'w1:p1', window: 'five-hour', resets: 'oops', until: now + 1 },
  { kind: 'block.held', task: 'row', pane: 'w1:p1', window: 'five-hour', resets: now + 1, until: 'oops' },
  { kind: 'run.claimed', runId: 7, lane: 'review' },
  { kind: 'phase.entered', phase: 'oops' },
  { kind: 'decision.opened', decision: null },
])('skips an event of the wrong shape like a broken line: %j', bad => {
  const good = [claim, reading('codex', 20), { kind: 'window.read', readings: [pane('w1:p1', 30, now + 2_000)] },
    { kind: 'codex.account_read', account }]
  const damaged = log(...good, bad, { kind: 'progress.seen' })
  expect(damaged).toEqual({ ...log(...good, { kind: 'progress.seen' }, { kind: 'progress.seen' }), damaged: 1 })
  expect(instanceStatus(settings, [damaged], [], [], now, 'w1:p1')).toMatchObject({
    unrecorded: expect.arrayContaining(['/runs/0/phase']), chat: { percent: 30 },
    pools: [{ id: 'child' }, { id: 'claude', percent: 30 }, { id: 'codex', percent: 20 }],
  })
})
