import { spawn, type ChildProcess } from 'node:child_process'
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, expect, it } from 'vitest'

import { countProgress, waitForProgress } from './support/progress-wait.js'

const line = (event: object): string => `${JSON.stringify(event)}\n`
let tick = 0
const heartbeat = (): string => line({ at: ++tick, id: String(tick), kind: 'signal.seen', task: 't', signal: { kind: 'went-working', at: tick } })
const noRoom = (task: string): string => line({ at: ++tick, id: String(tick), kind: 'run.no_room', task, why: 'at-the-lane-cap' })
const painted = line({ at: 1, kind: 'signal.seen', task: 't', signal: { kind: 'pane-painted', at: 1 } })
const progress = line({ at: 1, kind: 'progress.seen', task: 't' })

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map(async (cleanup) => cleanup()))
})

async function setup(): Promise<{ log: string; child: ChildProcess }> {
  const folder = await mkdtemp(join(tmpdir(), 'positronic-progress-wait-'))
  const log = join(folder, 'events.jsonl')
  await writeFile(log, '')
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  cleanups.push(async () => {
    child.kill()
    await rm(folder, { recursive: true, force: true })
  })
  return { log, child }
}

/** Append `text` to the log every `everyMs` until the returned stop is called. */
function keepAppending(log: string, text: () => string, everyMs: number): () => void {
  const timer = setInterval(() => { appendFile(log, text()).catch(() => undefined) }, everyMs)
  return () => clearInterval(timer)
}

it('counts no went-working signal, a repeated run.no_room once, and every other event each time', () => {
  const lines = [heartbeat(), heartbeat(), noRoom('beta'), noRoom('gamma'), noRoom('beta'), painted, painted, progress, '{"kind":']
    .map(text => text.trim())
  // Beta's and gamma's first no_room, both paints, the progress line and the torn line.
  expect(countProgress(lines)).toBe(6)
})

it('stalls, naming the wait, while the daemon only repeats a heartbeat and a no-room judgment', async () => {
  const { log, child } = await setup()
  let appended = 0
  const stop = keepAppending(log, () => (++appended % 2 === 0 ? heartbeat() : noRoom('beta')), 20)
  try {
    await expect(waitForProgress(child, async () => false, (done) => done, [log], 'task.stepped_up', 400))
      .rejects.toThrow('No progress for 400ms while waiting for task.stepped_up')
  } finally {
    stop()
  }
})

it('keeps waiting while real events arrive, a painted screen included', async () => {
  const { log, child } = await setup()
  let appended = 0
  const stop = keepAppending(log, () => (++appended % 2 === 0 ? painted : progress), 100)
  const startedAt = Date.now()
  try {
    await waitForProgress(child, async () => Date.now() - startedAt, (elapsed) => elapsed >= 1_200, [log], 'a long wait', 400)
  } finally {
    stop()
  }
  expect(appended).toBeGreaterThanOrEqual(8)
})
