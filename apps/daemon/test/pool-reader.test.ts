import { expect, it } from 'vitest'

import { instant, mins } from '../../../packages/deciding/src/index.js'
import { poolWindowReader } from '../src/pool-reader.js'

const print = JSON.stringify({ fiveHourPct: 22, weekPct: 31, resetsAt: '2026-11-09T09:00:00Z' })
const figures = { fiveHour: 22, week: 31, weekResetsAt: instant(Date.parse('2026-11-09T09:00:00Z')) }
const reader = { command: ['provider', 'usage'] }

/** Runs that answer when the test says, and remember whether they were told to stop. */
function held() {
  const runs: { readonly answer: (stdout: string | null) => void; readonly signal: AbortSignal }[] = []
  const run = (_argv: readonly string[], signal: AbortSignal): Promise<string | null> =>
    new Promise((answer) => { runs.push({ answer, signal }) })
  return { runs, run }
}

it('reads and caches a provider window per command, stamped with the time it ran', async () => {
  let at = instant(1_000)
  let calls = 0
  const windows = poolWindowReader(async () => {
    calls += 1
    return print
  }, () => at)

  const first = await windows.read(reader)
  at = instant(2_000)
  const cached = await windows.read(reader)

  expect(first).toEqual({ ...figures, readAt: instant(1_000) })
  expect(cached).toEqual(first)
  expect(calls).toBe(1)
})

it('treats a failed or malformed provider response as unavailable', async () => {
  const windows = poolWindowReader(async () => '{not json', () => instant(1_000))

  await expect(windows.read(reader)).resolves.toBeNull()
})

it('keeps a slow read going, and runs the command once however often it is asked', async () => {
  const { runs, run } = held()
  const windows = poolWindowReader(run, () => instant(1_000), { scope: 'slow' })

  await expect(windows.read(reader, { waitMs: 1 })).resolves.toBe('pending')
  await expect(windows.read(reader, { waitMs: 1 })).resolves.toBe('pending')
  expect(runs).toHaveLength(1)

  runs[0]!.answer(print)
  await expect(windows.read(reader)).resolves.toEqual({ ...figures, readAt: instant(1_000) })
  expect(runs).toHaveLength(1)
})

it('serves the last figure, with its own age, while the next read is slow', async () => {
  let at = instant(1_000)
  const { runs, run } = held()
  const windows = poolWindowReader(run, () => at, { scope: 'last-figure' })
  const first = windows.read(reader)
  runs[0]!.answer(print)
  await first

  at = instant(at + mins(6))
  await expect(windows.read(reader, { waitMs: 1 })).resolves.toEqual({ ...figures, readAt: instant(1_000) })
  expect(runs).toHaveLength(2)
  windows.close()
})

it('reads again when the kept figure is from before the instant the caller names', async () => {
  let at = instant(1_000)
  const { runs, run } = held()
  const windows = poolWindowReader(run, () => at, { scope: 'since' })
  const first = windows.read(reader)
  runs[0]!.answer(print)
  await first

  at = instant(3_000)
  await expect(windows.read(reader, { since: instant(2_000), waitMs: 1 })).resolves.toBe('pending')
  expect(runs).toHaveLength(2)
  windows.close()
})

it('shares one run of a command between two sessions, and stops it when the last one closes', async () => {
  const { runs, run } = held()
  const one = poolWindowReader(run, () => instant(1_000), { scope: 'shared' })
  const two = poolWindowReader(run, () => instant(1_000), { scope: 'shared' })
  await one.read(reader, { waitMs: 1 })
  await two.read(reader, { waitMs: 1 })
  expect(runs).toHaveLength(1)

  one.close()
  expect(runs[0]!.signal.aborted).toBe(false)
  two.close()
  expect(runs[0]!.signal.aborted).toBe(true)
  runs[0]!.answer(null)
})
