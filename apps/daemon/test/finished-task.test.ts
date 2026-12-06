import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, expect, it } from 'vitest'

import type { Event, EventDraft, PaneId, RunSeed, RunState } from '../../../packages/deciding/src/index.js'
import { EMPTY_RUN_STATE, absPath, costPerPoint, dollars, eventId, instant, mins, paneId, percent, reduce, ruleId, taskId, zone } from '../../../packages/deciding/src/index.js'
import type { EventLog } from '../../../packages/store/src/event-log.js'
import { finishedTaskCleanup } from '../src/finished-task.js'
import { readSentinels } from '../src/inputs.js'

/**
 * The cleanup after a finish is driven from the log: a task with `sentinel.seen` and no
 * `agent.retired` is cleaned up on every `readSentinels` pass until it succeeds, so neither a
 * crash between the two nor a failed close leaves a pane open or an adopted record unfiled.
 */

const TASK = 'alpha-row'
const PANE = paneId('w1:p1')
const seed: RunSeed = {
  zone: zone('America/New_York'), rate: costPerPoint(0.39), ceiling: percent(85), deadline: null,
  concurrency: 1, idleSpan: mins(20), refill: false, recapWait: mins(10),
}
const STARTED = Date.now() - 60_000

let scratch: string | undefined
afterEach(async () => {
  if (scratch !== undefined) await rm(scratch, { recursive: true, force: true })
  scratch = undefined
})

function memoryLog(): EventLog & { readonly list: Event[] } {
  const list: Event[] = []
  return {
    list,
    events: async () => [...list],
    append: async (draft: EventDraft) => {
      const event = { ...draft, id: eventId(`finished-${list.length + 1}`) } as Event
      list.push(event)
      return event
    },
    replay: async (state: RunState) => list.reduce(reduce, state),
  }
}

/** An adopted run with TASK started in PANE, and the old engine's done folder. */
async function adoptedRun() {
  scratch = await mkdtemp(join(tmpdir(), 'positronic-finished-task-'))
  const done = join(scratch, 'var', 'dispatch', 'done')
  const sentinels = join(scratch, 'sentinels')
  await mkdir(done, { recursive: true })
  await mkdir(sentinels)
  const log = memoryLog()
  await log.append({
    kind: 'task.started', at: instant(STARTED), task: taskId(TASK), pane: PANE, model: null, effort: null,
    origin: { kind: 'core', rule: ruleId('finished-task-test') }, causedBy: null,
  })
  const initial: RunState = {
    ...EMPTY_RUN_STATE(seed),
    queue: [{ id: taskId(TASK), budget: dollars(1), minutes: mins(5), lock: null, brief: 'Do alpha.', cwd: absPath(scratch) }],
  }
  const closes: Array<[string, PaneId | undefined]> = []
  let failures: Error[] = []
  const closeWorkspace = async (name: string, pane?: PaneId): Promise<void> => {
    closes.push([name, pane])
    const failure = failures.shift()
    if (failure !== undefined) throw failure
  }
  const pass = async () => readSentinels(log, await log.replay(initial), {
    sentinelsDir: sentinels, legacyDoneDir: done, now: instant(Date.now()), afterSeen: finishedTaskCleanup(closeWorkspace),
  })
  /** What the old engine's `sentinel.py` writes, newer than the task's start. */
  const finish = async () => {
    const record = join(done, `${TASK}.json`)
    await writeFile(record, JSON.stringify({
      task: TASK, finished_at: new Date().toISOString(), elapsed_minutes: 1, status: 'done', outcome: 'Did alpha.', next: null, produced: [],
    }))
    const fresh = new Date(Date.now() + 2_000)
    await utimes(record, fresh, fresh)
  }
  const kinds = (kind: string) => log.list.filter((event) => event.kind === kind)
  return { done, log, closes, pass, finish, kinds, failWith: (...errors: Error[]) => { failures = errors } }
}

it('cleans up after a crash between sentinel.seen and its cleanup, then does nothing more', async () => {
  const run = await adoptedRun()
  await run.finish()
  // The crashed run logged the finish and died before it filed the record or closed the pane.
  await run.log.append({ kind: 'sentinel.seen', at: instant(Date.now()), task: taskId(TASK), seenAt: instant(Date.now()), outcome: 'Did alpha.', next: null, produced: [] })

  await run.pass()
  expect(await readdir(run.done)).toEqual(['archive'])
  expect(await readdir(join(run.done, 'archive'))).toEqual([`${TASK}.json`])
  expect(run.closes).toEqual([[TASK, PANE]])
  expect(run.kinds('agent.retired')).toEqual([expect.objectContaining({ task: TASK, agent: TASK })])

  await run.pass()
  expect(run.closes).toEqual([[TASK, PANE]])
  expect(run.kinds('agent.retired')).toHaveLength(1)
  expect(run.kinds('sentinel.seen')).toHaveLength(1)
  expect(run.kinds('daemon.fault_observed')).toEqual([])
})

it('retries a failed cleanup each pass, logs each failure message once, and retires the task when it succeeds', async () => {
  const run = await adoptedRun()
  run.failWith(new Error('herdr: socket refused'), new Error('herdr: socket refused'), new Error('herdr: timed out'))
  await run.finish()

  await run.pass()
  expect(run.kinds('sentinel.seen')).toHaveLength(1)
  // The record is filed even though the pane would not close.
  expect(await readdir(join(run.done, 'archive'))).toEqual([`${TASK}.json`])
  await run.pass()
  await run.pass()
  expect(run.kinds('agent.retired')).toEqual([])
  await run.pass()
  await run.pass()

  expect(run.closes).toEqual(Array.from({ length: 4 }, () => [TASK, PANE]))
  expect(run.kinds('daemon.fault_observed').map((event) => event.kind === 'daemon.fault_observed' ? event.message : null)).toEqual([
    `closing the pane of ${TASK}: herdr: socket refused`,
    `closing the pane of ${TASK}: herdr: timed out`,
  ])
  expect(run.kinds('agent.retired')).toHaveLength(1)
  expect(await readdir(run.done)).toEqual(['archive'])
})

it('counts a pane herdr says does not exist as closed', async () => {
  const run = await adoptedRun()
  run.failWith(new Error(`Command failed: herdr pane close ${PANE}\n{"error":{"code":"pane_not_found"}}`))
  await run.finish()

  await run.pass()

  expect(run.closes).toEqual([[TASK, PANE]])
  expect(run.kinds('daemon.fault_observed')).toEqual([])
  expect(run.kinds('agent.retired')).toEqual([expect.objectContaining({ task: TASK, agent: TASK })])
})
