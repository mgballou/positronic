import { describe, expect, it } from 'vitest'

import {
  EMPTY_RUN_STATE, absPath, clockFace, costPerPoint, dollars, instant, lockId, mins, paneId, percent, runId, taskId, zone,
} from '../../../packages/deciding/src/index.js'
import type { PromptKind, RunSeed, RunState, Task } from '../../../packages/deciding/src/index.js'
import { promptFor, render } from '../../../packages/deciding/src/prompt.js'
import type { EventLog } from '../../../packages/store/src/event-log.js'
import { mayPut, promptText, runPromptSlots, runPromptWake } from '../src/run-prompts.js'
import { queueEmptyWake } from '../src/desk-prompts.js'
import { scratchDaemon } from './support/scratch-daemon.js'

/**
 * The decision asks the run pane for nine kinds of prompt and the
 * daemon sent one. Every kind it asks for, and every lane wake, must now render from the
 * run's own state with no slot missing, and go to the pane as the whole prompt.
 */

/** Each kind `decide` wakes the run pane with, besides `queue-empty`, and the three lane wakes. */
const BUILT: readonly PromptKind[] = [
  'midnight-wake', 'noon-wake', 'lane-wake', 'feed-queue', 'nothing-fits', 'window-exhausted',
  'resume-after-limit', 'precondition-expired', 'instruction-uncaptured', 'build-recap', 'orphan-adopted',
]

const seed: RunSeed = {
  zone: zone('America/New_York'), rate: costPerPoint(0.39), ceiling: percent(85), deadline: instant(1_800_000_000_000),
  concurrency: 1, idleSpan: mins(20), refill: true, recapWait: mins(10),
}
const row = (id: string, over: Partial<Task> = {}): Task => ({
  id: taskId(id), budget: dollars(4), minutes: mins(5), lock: lockId('repo'), brief: `Do ${id}.`, cwd: absPath('/tmp/work'), ...over,
})
const context = { folder: '/instance', lane: 'night', controlDir: '/state/control', recapPath: '/state/recaps/unit-run.json' }
const NOW = instant(1_799_990_000_000)
const at = (n: number) => instant(1_799_980_000_000 + n)

/** A run that has refused three rows, lost one to the limit, and adopted an orphan. */
const busy = (): RunState => ({
  ...EMPTY_RUN_STATE(seed),
  runId: runId('unit-run'),
  queue: [row('waits-row', { preconditions: [{ kind: 'after', tasks: [taskId('elsewhere')] }] }), row('big-row', { budget: dollars(9) }), row('near-row', { budget: dollars(5) }), row('lost-row')],
  started: [taskId('lost-row')],
  recent: [
    { id: 'e3', at: at(3), kind: 'task.adopted', task: taskId('stray-agent'), pane: paneId('w1:p9'), origin: { kind: 'core' }, causedBy: null },
  ] as unknown as RunState['recent'],
  // What the fold keeps of three refusals whose `run.no_room` lines have scrolled out of `recent`.
  noRoom: [
    { task: taskId('waits-row'), key: 'a', why: 'precondition-unmet', shortfall: 0, at: at(1) },
    { task: taskId('big-row'), key: 'b', why: 'no-room', shortfall: 3, at: at(2) },
    { task: taskId('near-row'), key: 'c', why: 'no-room', shortfall: 1, at: at(2) },
  ],
})

describe('the nothing-fits prompt, at the daemon entry point', () => {
  it('shows the room of the standstill it is sent for, not of the first refusal', async () => {
    const daemon = await scratchDaemon('nothing-fits-room')
    try {
      const { session } = daemon
      await daemon.add({ id: 'dear-row', budget: 8.5, minutes: 5, lock: null, cwd: daemon.folder, brief: 'do it', agent: { kind: 'claude' } })
      await session.readInputs()
      /** One tick with the Claude window `spent` percent, in the window that resets at `face`. */
      const tickAt = async (spent: number, face: string) => {
        const now = instant(daemon.clock())
        await session.log.append({
          kind: 'window.read', at: now,
          readings: [{
            kind: 'reading', percent: percent(spent), resetFace: clockFace(face), readAt: now,
            source: paneId('w1:p1'), paneState: 'working', instrument: 'payload', weekPercent: null,
          }],
        })
        await session.dispatch(await session.nextDecision())
        const standstill = (await session.log.events()).findLast((event) => event.kind === 'run.nothing_fits')
        if (standstill?.kind !== 'run.nothing_fits' || standstill.by === 'the-deadline') throw new Error('no standstill for the room')
        return standstill.headroom
      }
      const promptRoom = () => daemon.sent.findLast((text) => text.includes('Nothing left in the queue fits'))
        ?.match(/has (\$[0-9.]+) of room/)?.[1]

      const first = await tickAt(82, '11:35pm')
      expect(promptRoom()).toBe(`$${first.toFixed(2)}`)

      // Ten minutes on, that window has reset and the next is less spent: a new standstill for the same reason.
      daemon.advance(10 * 60_000)
      const second = await tickAt(80, '4:00am')
      expect(second).toBeGreaterThan(first)
      expect((await session.log.events()).filter((event) => event.kind === 'run.no_room')).toHaveLength(1)
      expect(promptRoom()).toBe(`$${second.toFixed(2)}`)
    } finally {
      await daemon.close()
    }
  })
})

describe('the run-pane prompts the decision asks for', () => {
  it('renders the ceiling the run used to hold the Claude window', () => {
    const state = { ...busy(), ceiling: percent(95) }
    const prompt = promptFor('window-exhausted')
    expect(render(prompt, runPromptSlots('window-exhausted', state, context, NOW)!).body).toContain('a ceiling of 95 percent')
  })

  it('fills every slot of every kind, from an empty run and from a busy one', () => {
    for (const state of [{ ...EMPTY_RUN_STATE(seed), runId: runId('unit-run') }, busy()]) {
      for (const kind of BUILT) {
        const slots = runPromptSlots(kind, state, context, NOW)
        expect(slots, kind).not.toBeNull()
        expect(Object.keys(slots!).sort(), kind).toEqual([...promptFor(kind).needs].sort())
        expect(render(promptFor(kind), slots!).body, kind).not.toMatch(/\{[a-zA-Z]+\}/)
      }
    }
  })

  it('names what the run knows: the refused rows, the row the limit took, the adopted agent, the recap', () => {
    const state = busy()
    expect(runPromptSlots('nothing-fits', state, context, NOW)).toMatchObject({
      task: 'near-row', ask: '$5.00 (no-room)', room: '$4.00 of room',
      refused: '- waits-row: precondition-unmet, asks $4.00\n- big-row: no-room, asks $9.00\n- near-row: no-room, asks $5.00',
    })
    expect(runPromptSlots('resume-after-limit', state, context, NOW)?.['outstanding']).toBe('- lost-row: started, and its pane is gone with no sentinel')
    expect(runPromptSlots('precondition-expired', state, context, NOW)).toMatchObject({
      task: 'waits-row', since: new Date(at(1)).toISOString(), answerPath: '/state/control/precondition-expired.json', promptId: 'precondition-expired',
    })
    expect(runPromptSlots('orphan-adopted', state, context, NOW)).toMatchObject({ agent: 'stray-agent', pane: 'w1:p9' })
    expect(runPromptSlots('build-recap', state, context, NOW)).toMatchObject({ localPath: '/state/recaps/unit-run.json', runId: 'unit-run' })
    expect(runPromptSlots('lane-wake', state, context, NOW)).toMatchObject({ lane: 'night', queuePath: '/instance/queue/night', pending: '3' })
  })

  it('builds nothing for a kind another path owns', () => {
    for (const kind of ['queue-empty', 'recover-unknown-state', 'agent-blocked', 'task-brief'] as const) {
      expect(runPromptSlots(kind, busy(), context, NOW)).toBeNull()
    }
  })
})

describe('putting a prompt again', () => {
  const asked = (landed: number, asks: number): RunState => ({
    ...EMPTY_RUN_STATE(seed), asked: { 'lane-wake': { since: NOW, asks, landed }, 'build-recap': { since: NOW, asks, landed } },
  } as RunState)

  it('stops once a send landed or three tries failed, except the recap, which the decider bounds', () => {
    expect(mayPut(EMPTY_RUN_STATE(seed), 'lane-wake')).toBe(true)
    expect(mayPut(asked(0, 2), 'lane-wake')).toBe(true)
    expect(mayPut(asked(0, 3), 'lane-wake')).toBe(false)
    expect(mayPut(asked(1, 1), 'lane-wake')).toBe(false)
    expect(mayPut(asked(1, 1), 'build-recap')).toBe(true)
  })
})

describe('the text the pane is sent', () => {
  it('is the preamble, the subject, the body and the line naming the skill, as the old engine sent it', async () => {
    const appended: { readonly kind: string; readonly prompt?: string }[] = []
    let state: RunState = { ...EMPTY_RUN_STATE(seed), runId: runId('unit-run') }
    const log = {
      replay: async () => state,
      append: async (event: { readonly kind: string; readonly prompt?: PromptKind }) => {
        appended.push(event)
        if (event.kind === 'prompt.sent' && event.prompt !== undefined) state = { ...state, asked: { [event.prompt]: { since: NOW, asks: 1, landed: 1 } } }
        return event
      },
    } as unknown as EventLog
    const sent: string[] = []
    const wake = runPromptWake({
      log, seed: state, clock: () => Number(NOW), name: 'nova',
      context: { ...context, preamble: 'You are the desk.', skills: { 'lane-wake': 'waking-in-a-lane' } },
      send: async (_kind, text) => { sent.push(text); return 'nova-runner' },
    })

    expect(await wake('lane-wake')).toBe(true)
    expect(await wake('lane-wake')).toBe(true)
    expect(await wake('queue-empty')).toBe(false)
    expect(sent).toHaveLength(1)
    const rendered = render(promptFor('lane-wake'), runPromptSlots('lane-wake', { ...EMPTY_RUN_STATE(seed), runId: runId('unit-run') }, context, NOW)!, 'You are the desk.', 'waking-in-a-lane')
    expect(sent[0]).toBe(promptText(rendered))
    expect(sent[0]).toMatch(/^You are the desk\.\n\nStart the run for this lane\n\nIt's /)
    expect(sent[0]).toMatch(/Run what is queued for this lane, in order\. Answer with the `waking-in-a-lane` skill\.$/)
    expect(appended.map((event) => [event.kind, event.prompt])).toEqual([['prompt.putting', 'lane-wake'], ['prompt.sent', 'lane-wake']])
  })
})

describe('the blocks a run-pane prompt carries', () => {
  // Review of the run-pane sends rendered with no blocks, so `queue-empty` lost `subject-work` and
  // `build-recap` lost `published-page`, the blocks `fragmentsFor` picks for those kinds.
  const fragments = { 'subject-work': 'Pick subjects from the plan.', 'published-page': 'Publish pages to the site.', film: 'Encode with the film preset.' }
  const fakeLog = (initial: RunState) => {
    let state = initial
    return {
      replay: async () => state,
      append: async (event: { readonly kind: string; readonly prompt?: PromptKind }) => {
        if (event.kind === 'prompt.sent' && event.prompt !== undefined) state = { ...state, asked: { ...state.asked, [event.prompt]: { since: NOW, asks: 1, landed: 1 } } }
        return event
      },
    } as unknown as EventLog
  }

  it('sends build-recap with published-page and no other block', async () => {
    const state: RunState = { ...EMPTY_RUN_STATE(seed), runId: runId('unit-run') }
    const sent: string[] = []
    const wake = runPromptWake({
      log: fakeLog(state), seed: state, clock: () => Number(NOW), name: 'nova',
      context: { ...context, preamble: 'You are the desk.', fragments },
      send: async (_kind, text) => { sent.push(text); return 'nova-runner' },
    })
    expect(await wake('build-recap')).toBe(true)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatch(/^You are the desk\.\n\nPublish pages to the site\.\n\nPublish the recap\n\n/)
    expect(sent[0]).not.toContain('Pick subjects from the plan.')
    expect(sent[0]).not.toContain('Encode with the film preset.')
  })

  it('sends queue-empty with subject-work and no other block', async () => {
    const state: RunState = { ...EMPTY_RUN_STATE(seed), runId: runId('unit-run') }
    const sent: string[] = []
    const wake = queueEmptyWake({
      log: fakeLog(state), seed: state, clock: () => Number(NOW), run: 'unit-run', name: 'nova',
      prompts: { preamble: 'You are the desk.', fragments },
      context: { folder: '/instance', lane: 'night', controlDir: '/state/control' },
      send: async (text) => { sent.push(text); return 'nova-runner' },
    })
    await wake()
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatch(/^You are the desk\.\n\nPick subjects from the plan\.\n\n/)
    expect(sent[0]).not.toContain('Publish pages to the site.')
    expect(sent[0]).not.toContain('Encode with the film preset.')
  })
})
