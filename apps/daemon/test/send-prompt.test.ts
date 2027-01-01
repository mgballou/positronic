import { readFile, readdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import {
  EMPTY_RUN_STATE, absPath, agentName, costPerPoint, dollars, eventId, instant, laneId, mins, paneId, percent, ruleId, runId, taskId, zone,
} from '../../../packages/deciding/src/index.js'
import type { Event, EventDraft, RunSeed, Task } from '../../../packages/deciding/src/index.js'
import { quietOf } from '../../../packages/deciding/src/completion.js'
import { reduce } from '../../../packages/deciding/src/reduce.js'
import { superviseObservedRow } from '../src/dispatch.js'
import type { DaemonTaskRuntime } from '../src/dispatch.js'
import { HelperStartError } from '../src/helper-start.js'
import { mayPut } from '../src/run-prompts.js'
import { sendPromptOnce, settleLeftoverPrompts } from '../src/send-prompt.js'

const seed: RunSeed = {
  zone: zone('UTC'), rate: costPerPoint(3), ceiling: percent(85), deadline: null,
  concurrency: 1, idleSpan: mins(20), refill: true, recapWait: mins(10),
}
const cause = { origin: { kind: 'core', rule: ruleId('test') }, causedBy: null } as const
const row: Task = { id: taskId('row-a'), budget: dollars(1), minutes: mins(120), lock: null, brief: 'Do it.', cwd: absPath('/tmp/row-a') }

function memoryLog(drafts: readonly EventDraft[] = []) {
  const events: Event[] = []
  const append = async (draft: EventDraft): Promise<Event> => {
    const event: Event = { ...draft, id: eventId(String(events.length + 1).padStart(12, '0')) }
    events.push(event)
    return event
  }
  for (const draft of drafts) void append(draft)
  return { append, events: async () => [...events], all: events, state: () => events.reduce(reduce, EMPTY_RUN_STATE(seed)) }
}

const claimed: EventDraft = { at: instant(1), kind: 'run.claimed', runId: runId('r'), lane: laneId('night'), title: 'r', ...cause }
const running: readonly EventDraft[] = [
  claimed,
  { at: instant(1), kind: 'queue.edited', edit: { kind: 'add', task: row, origin: cause.origin }, outcome: { kind: 'applied' }, ...cause },
  { at: instant(2), kind: 'task.started', task: row.id, pane: paneId('p'), model: null, effort: null, ...cause },
]
const putting = (prompt: Extract<EventDraft, { kind: 'prompt.putting' }>['prompt'], to: string, slots = {}): EventDraft =>
  ({ at: instant(3), kind: 'prompt.putting', prompt, to: agentName(to), slots, ...cause })

describe('one send', () => {
  it('writes the intent before the pane gets the prompt, then who took it', async () => {
    const log = memoryLog()
    let atSend: readonly string[] = []
    const outcome = await sendPromptOnce({
      append: log.append, clock: () => 5, prompt: 'feed-queue', to: 'nova-runner', slots: { runId: 'r' },
      send: async () => { atSend = log.all.map((event) => event.kind); return 'nova-helper' },
    })
    expect(outcome).toEqual({ kind: 'sent' })
    expect(atSend).toEqual(['prompt.putting'])
    expect(log.all).toMatchObject([
      { kind: 'prompt.putting', to: 'nova-runner', slots: { runId: 'r' } }, { kind: 'prompt.sent', to: 'nova-helper', slots: { runId: 'r' } },
    ])
    expect(log.all[1]).not.toHaveProperty('assumed')
  })

  it('logs a refusal under the helper that refused it, and settles the intent', async () => {
    const log = memoryLog()
    const outcome = await sendPromptOnce({
      append: log.append, clock: () => 5, prompt: 'feed-queue', to: 'nova-runner', slots: {},
      send: async () => { throw new HelperStartError('nova-helper', new Error('no room')) },
    })
    expect(outcome.kind).toBe('undelivered')
    expect(log.all.at(-1)).toMatchObject({ kind: 'prompt.undelivered', to: 'nova-helper', why: 'no room' })
    expect(await settleLeftoverPrompts(log, 9)).toBe(0)
  })

  it('never calls a prompt undelivered because its outcome could not be logged', async () => {
    const log = memoryLog()
    await expect(sendPromptOnce({
      append: async (event) => { if (event.kind === 'prompt.sent') throw new Error('log is gone'); return log.append(event) },
      clock: () => 5, prompt: 'feed-queue', to: 'nova-runner', slots: {}, send: async () => undefined,
    })).rejects.toThrow('log is gone')
    expect(log.all.map((event) => event.kind)).toEqual(['prompt.putting'])
    // The same daemon does not put it again either.
    expect(mayPut(log.state(), 'feed-queue')).toBe(false)
  })
})

describe('a leftover intent when the run is opened again', () => {
  it('folds as a prompt that landed, once', async () => {
    const log = memoryLog([claimed, putting('feed-queue', 'nova-runner', { runId: 'r' })])
    expect(await settleLeftoverPrompts(log, 9)).toBe(1)
    expect(log.all.at(-1)).toMatchObject({ kind: 'prompt.sent', to: 'nova-runner', slots: { runId: 'r' }, assumed: true })
    expect(log.state()).toMatchObject({ putting: [], asked: { 'feed-queue': { asks: 1, landed: 1 } } })
    expect(await settleLeftoverPrompts(log, 10)).toBe(0)
  })

  it('counts a quiet task as nudged, so it is not nudged again', async () => {
    const log = memoryLog([...running, putting('quiet-task', 'row-a')])
    const at = Number(mins(21))
    await settleLeftoverPrompts(log, at)
    expect(log.all.slice(-2).map((event) => event.kind)).toEqual(['task.nudged', 'prompt.sent'])
    expect(quietOf(row.id, log.state(), instant(at + Number(mins(21))), false).kind).toBe('abandon')
  })

  it('writes no second nudge when only the last line was lost', async () => {
    const log = memoryLog([...running, putting('quiet-task', 'row-a'), { at: instant(4), kind: 'task.nudged', task: row.id, attempt: 1, ...cause }])
    await settleLeftoverPrompts(log, 9)
    expect(log.all.filter((event) => event.kind === 'task.nudged')).toHaveLength(1)
    expect(log.all.at(-1)?.kind).toBe('prompt.sent')
  })

  it('counts a wrap-up as asked, so the row is not asked again', async () => {
    const log = memoryLog([...running, putting('wrap-up', 'row-a', { task: 'row-a', cutoff: '2026-11-08T13:30:00.000Z' })])
    await settleLeftoverPrompts(log, 9)
    expect(log.all.slice(-2)).toMatchObject([
      { kind: 'task.wrap_up_asked', task: 'row-a', cutoff: Date.parse('2026-11-08T13:30:00Z') },
      { kind: 'prompt.sent', prompt: 'wrap-up', assumed: true },
    ])
    expect(log.state().running[0]?.wrapUpAsked).toBe(true)
  })

  it('keeps an idle pool’s ask apart from the lane’s', async () => {
    const log = memoryLog([claimed, putting('queue-empty', 'nova-helper', { idlePool: 'codex' })])
    await settleLeftoverPrompts(log, 9)
    expect(log.state().idlePoolsAsked).toEqual(['codex'])
    expect(log.state().asked['queue-empty']).toBeUndefined()
  })

  it('pairs each outcome with its own task', async () => {
    const log = memoryLog([claimed, putting('task-brief', 'row-a'), putting('task-brief', 'row-b'),
      { at: instant(4), kind: 'prompt.sent', prompt: 'task-brief', to: agentName('row-b'), slots: {}, ...cause }])
    await settleLeftoverPrompts(log, 9)
    expect(log.all.at(-1)).toMatchObject({ prompt: 'task-brief', to: 'row-a', assumed: true })
  })

  it('settles the right notice after overlapping sends to the same owner', async () => {
    const first = { ...cause, causedBy: eventId('first-stuck') }
    const second = { ...cause, causedBy: eventId('second-stuck') }
    const log = memoryLog([{ ...putting('agent-blocked', 'nova-runner'), ...first }])
    for (const current of [cause, second]) {
      await sendPromptOnce({
        append: log.append, clock: () => 5, prompt: 'agent-blocked', to: 'nova-runner', slots: {}, cause: current,
        send: async () => { if (current === second) throw new Error('no room') },
      })
    }
    expect(await settleLeftoverPrompts(log, 9)).toBe(1)
    expect(log.all.at(-1)).toMatchObject({ kind: 'prompt.sent', causedBy: first.causedBy, assumed: true })
    expect(log.all.find(event => event.kind === 'prompt.undelivered')).toMatchObject({ causedBy: second.causedBy })
  })

})

describe('supervision after a restart', () => {
  const BUSY = 'Still busy: retry the same command'

  /** Reads `screens` one at a time as a new daemon would: nothing in memory, the log on disk. */
  async function read(log: ReturnType<typeof memoryLog>, screens: readonly string[], clock: { now: number }): Promise<void> {
    const runtime: DaemonTaskRuntime = {
      adapters: {}, now: () => clock.now, replay: async () => log.state(), append: log.append, events: log.events,
      sendPrompt: async () => undefined, observePane: async () => ({ kind: 'closed' }),
      supervision: new Map(), paneFaults: new Map(), autonomy: { row: 'normal' },
    }
    for (const screen of screens) {
      clock.now += 1_000
      await superviseObservedRow(row, instant(0), log.state(), screen, runtime, { row: 'normal' })
    }
  }
  const asked = (log: ReturnType<typeof memoryLog>) => log.all.flatMap((event) =>
    event.kind === 'prompt.sent' ? [event.prompt] : event.kind === 'task.stuck' ? ['stuck'] : [])

  it('goes on from the stage the row had reached', async () => {
    const log = memoryLog(running), clock = { now: 10_000 }
    // Each call is a new daemon, and the pane never moves.
    for (let daemon = 0; daemon < 5; daemon += 1) await read(log, Array<string>(4).fill(BUSY), clock)
    expect(asked(log)).toEqual(['status-check', 'approach-change', 'stuck'])
  })

  it('starts over after work resumes outside the reply window, even after a restart', async () => {
    const log = memoryLog(running), clock = { now: 10_000 }
    await read(log, Array<string>(4).fill(BUSY), clock)
    clock.now += Number(mins(1))
    await read(log, [BUSY, 'A new line of work'], clock)
    await read(log, Array<string>(4).fill('A new line of work'), clock)
    expect(asked(log)).toEqual(['status-check', 'status-check'])
  })

  /** What the daemon logs of a file it saw change: an edit in the row's folder names the file, a saved checkpoint does not. */
  const fileChanged = async (log: ReturnType<typeof memoryLog>, at: number, edited?: string): Promise<void> => {
    if (edited !== undefined) await log.append({ at: instant(at), kind: 'progress.seen', task: row.id, signal: { kind: 'new-diff-ground', evidence: edited }, ...cause })
    await log.append({ at: instant(at), kind: 'signal.seen', task: row.id, signal: { kind: 'file-changed', at: instant(at) }, ...cause })
  }

  it('starts over after a file edit, whose screen never moved', async () => {
    const log = memoryLog(running), clock = { now: 10_000 }
    await read(log, Array<string>(4).fill(BUSY), clock)
    await fileChanged(log, clock.now, 'src/a.ts:abc')
    await read(log, Array<string>(4).fill(BUSY), clock)
    expect(asked(log)).toEqual(['status-check', 'status-check'])
  })

  it('starts a stuck row over after a file edit', async () => {
    const log = memoryLog(running), clock = { now: 10_000 }
    await read(log, Array<string>(12).fill(BUSY), clock)
    await fileChanged(log, clock.now, 'src/a.ts:abc')
    await read(log, Array<string>(4).fill(BUSY), clock)
    expect(asked(log)).toEqual(['status-check', 'approach-change', 'stuck', 'status-check'])
  })

  it.each([
    { reached: 'stuck', screens: 12, before: ['status-check', 'approach-change', 'stuck'], after: [] },
    { reached: 'asked for its status', screens: 4, before: ['status-check'], after: ['approach-change'] },
  ])('keeps a row $reached where it stood after it saved its checkpoint', async ({ screens, before, after }) => {
    const log = memoryLog(running), clock = { now: 10_000 }
    await read(log, Array<string>(screens).fill(BUSY), clock)
    expect(asked(log)).toEqual(before)
    await fileChanged(log, clock.now)
    await read(log, Array<string>(4).fill(BUSY), clock)
    expect(asked(log)).toEqual([...before, ...after])
  })

  it('starts a row’s new pane from the first stage', async () => {
    const log = memoryLog(running), clock = { now: 10_000 }
    await read(log, Array<string>(4).fill(BUSY), clock)
    await log.append(running[2]!)
    await read(log, Array<string>(4).fill(BUSY), clock)
    expect(asked(log)).toEqual(['status-check', 'status-check'])
  })
})

it('has one place that logs a prompt, so no send site can skip the intent', async () => {
  const folder = fileURLToPath(new URL('../src/', import.meta.url))
  const writes: string[] = [], sends: string[] = []
  for (const file of (await readdir(folder)).filter((name) => name.endsWith('.ts'))) {
    for (const line of (await readFile(`${folder}${file}`, 'utf8')).split('\n')) {
      if (/kind: 'prompt\.(putting|sent|undelivered)'(?! \})/.test(line) && !line.includes('readonly kind')) writes.push(file)
      // Every call that puts text in a pane sits in a `send` handed to the helper, or in the router those use.
      if (/\.sendPrompt\(|sendRenderedPrompt\(\{/.test(line) && !/\bsend(:| =) \(/.test(line)) sends.push(line.trim())
    }
  }
  expect([...new Set(writes)]).toEqual(['send-prompt.ts'])
  expect(sends).toEqual(['await route.sendPrompt(target, input.body)'])
})
