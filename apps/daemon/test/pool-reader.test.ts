import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, it, onTestFinished } from 'vitest'

import { instant, mins, secs } from '../../../packages/deciding/src/index.js'
import { poolWindowReader, readerCommand } from '../src/pool-reader.js'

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

it('reads a version 2 answer, and says why it refused one', async () => {
  const daily = { name: 'daily', minutes: 1440, percent: 40, resetsAt: null }
  const answers = [{ version: 2, windows: [daily] }, { version: 2, windows: [{ ...daily, minutes: undefined }] }, { version: 3 }]
  let at = instant(1_000)
  const windows = poolWindowReader(async () => JSON.stringify(answers.shift()), () => at, { scope: 'version-2' })

  await expect(windows.read(reader)).resolves.toEqual({ windows: [daily], readAt: instant(1_000) })
  at = instant(at + mins(6))
  await expect(windows.read(reader)).resolves.toEqual({ refused: expect.stringMatching(/^windows\[0\]\.minutes /) })
  at = instant(at + mins(6))
  await expect(windows.read(reader)).resolves.toEqual({ refused: expect.stringMatching(/^version /) })
})

it.each([
  ['the instant the answer arrived', 0, true],
  ['a millisecond after it', 1, false],
])('takes a print’s readAt of %s only if it is not in the future', async (_, past, taken) => {
  // A real epoch time: a smaller readAt reads as epoch seconds and is dropped before this rule.
  const ran = Date.parse('2026-11-09T08:00:00Z')
  const arrived = ran + 500
  let at = instant(ran)
  const { runs, run } = held()
  const windows = poolWindowReader(run, () => at, { scope: `future-${past}` })
  const read = windows.read(reader)
  at = instant(arrived)
  runs[0]!.answer(JSON.stringify({ fiveHourPct: 22, weekPct: 31, resetsAt: '2026-11-09T09:00:00Z', readAt: arrived + past }))

  await expect(read).resolves.toEqual({ ...figures, readAt: instant(taken ? arrived : ran) })
})

it('kills a reader that hangs past its limit, though it ignores SIGTERM', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'positronic-reader-hang-'))
  const stop = new AbortController()
  onTestFinished(async () => {
    stop.abort()
    await rm(cwd, { recursive: true, force: true })
  })
  const hang = `process.on('SIGTERM', () => {})
    require('node:fs').writeFileSync('reader-pid', String(process.pid))
    setInterval(() => {}, 1000)`

  await expect(readerCommand(cwd, secs(3))([process.execPath, '-e', hang], stop.signal)).resolves.toBeNull()

  const pid = Number(await readFile(join(cwd, 'reader-pid'), 'utf8'))
  expect(() => process.kill(pid, 0)).toThrow('ESRCH')
}, 20_000)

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
  let now = instant(1_000)
  const one = poolWindowReader(run, () => now, { scope: 'shared' })
  const two = poolWindowReader(run, () => now, { scope: 'shared' })
  const first = one.read(reader)
  runs[0]!.answer(print)
  await first
  await expect(two.read(reader, { waitMs: 1 })).resolves.toEqual({ ...figures, readAt: now })
  expect(runs).toHaveLength(1)

  now = instant(now + mins(5))
  await one.read(reader, { waitMs: 1 })
  await two.read(reader, { waitMs: 1 })
  expect(runs).toHaveLength(2)
  one.close()
  expect(runs[1]!.signal.aborted).toBe(false)
  two.close()
  expect(runs[1]!.signal.aborted).toBe(true)
  runs[1]!.answer(null)
})
