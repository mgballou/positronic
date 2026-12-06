/**
 * **FM-US-01: usage sits unspent overnight — the queue empties, a refill
 * never lands, or a pool sits idle while usage is left.**
 *
 * 30 September: 8 slots, and Codex ran nothing until 7 AM. The rules:
 * `queue-empty` asks for work, per pool, and a question the desk
 * pane does not take goes to a helper.
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { decide, idlePoolAsks, underfilledPools } from '../../packages/deciding/src/decide.js'
import { EMPTY_RUN_STATE } from '../../packages/deciding/src/event.js'
import type { Event, EventDraft, RunSeed, RunState } from '../../packages/deciding/src/event.js'
import { reduce } from '../../packages/deciding/src/reduce.js'
import { fakeHerdr, nightDaemon, row as nightRow } from './support/daemon-night.js'
import {
  agentName,
  clockFace,
  costPerPoint,
  dollars,
  eventId,
  instant,
  mins,
  paneId,
  percent,
  ruleId,
  taskId,
  zone,
} from '../../packages/deciding/src/primitives.js'
import { deliverToFor } from '../../packages/deciding/src/prompt.js'
import type { Task } from '../../packages/deciding/src/queue.js'

const NOW = instant(Date.UTC(2026, 8, 30, 5, 0))

const ROOM = [
  {
    kind: 'reading' as const,
    percent: percent(20),
    resetFace: clockFace('5:00am'),
    readAt: NOW,
    source: paneId('wN:p1'),
    paneState: 'working' as const,
  },
]

const window = { shape: 'window' as const, ceilingPct: percent(95) }

const SEED: RunSeed = {
  zone: zone('America/New_York'),
  rate: costPerPoint(0.39),
  ceiling: percent(95),
  deadline: instant(NOW + mins(420)),
  concurrency: 8,
  idleSpan: mins(20),
  refill: true,
  recapWait: mins(10),
  taskKind: 'claude',
  taskAgents: { default: {}, byClass: {} },
  pools: {
    claude: { concurrency: 2, budget: window },
    codex: { concurrency: 3, budget: window },
  },
}

const row = (id: string, pool: string): Task => ({
  id: taskId(id),
  budget: dollars(4),
  minutes: mins(30),
  lock: null,
  brief: `queue/briefs/${id}.md`,
  agent: { model: pool === 'codex' ? 'gpt-5.6-luna' : 'claude-opus-5', pool },
})

const working = (id: string, pool: string) => ({
  task: row(id, pool),
  pane: paneId(`${id}:pane`),
  since: NOW,
  pool,
  chainIndex: 0,
  waitedSeconds: 0,
})

/** Claude is full at 2 of 2; Codex runs nothing. */
const CLAUDE_FULL = [working('c1', 'claude'), working('c2', 'claude')]

const state = (over: Partial<RunState> = {}): RunState => ({
  ...EMPTY_RUN_STATE(SEED),
  phase: 'dispatching',
  readings: ROOM,
  queue: CLAUDE_FULL.map((r) => r.task),
  started: CLAUDE_FULL.map((r) => r.task.id),
  running: CLAUDE_FULL,
  ...over,
})

const asks = (s: RunState): boolean =>
  decide(s, NOW).commands.some((c) => c.kind === 'wake' && c.prompt === 'queue-empty')

describe('FM-US-01: room left and nothing to run asks for work', () => {
  it('asks when the queue has emptied and nothing runs', () => {
    expect(asks(state({ queue: [], started: [], running: [] }))).toBe(true)
  })

  /** A Claude row held on a file the world has not made: queued, but no help to Codex. */
  const held: Task = {
    ...row('held-on-an-asset', 'claude'),
    preconditions: [{ kind: 'file-exists', glob: 'assets/not-yet.png' }],
  }
  const codexIdle = state({ queue: [...CLAUDE_FULL.map((r) => r.task), held] })

  it('names the idle pool while another pool is full', () => {
    expect(underfilledPools(codexIdle, NOW)).toEqual([{ pool: 'codex', free: 3, concurrency: 3 }])
  })

  it('asks for the idle pool from dispatching with a row still queued', () => {
    const out = decide(codexIdle, NOW)
    expect(out.phase).toBe('dispatching')
    expect(asks(codexIdle)).toBe(true)
  })

  it('asks again on the next tick when the question did not land', () => {
    expect(asks(state({ asked: { 'queue-empty': { asks: 1, landed: 0, since: NOW } } }))).toBe(true)
  })

  it('sends the question to a helper once the desk pane has refused it twice', () => {
    expect(deliverToFor('queue-empty', { asks: 2, landed: 0 })).toBe('helper')
    expect(deliverToFor('queue-empty', { asks: 1, landed: 0 })).toBe('waits-for-the-pane')
  })

  it('(control) does not ask while every pool is working and a row waits for a slot', () => {
    const busy = [...CLAUDE_FULL, ...['x1', 'x2', 'x3'].map((id) => working(id, 'codex'))]
    const full = state({
      running: busy,
      queue: [...busy.map((r) => r.task), row('next', 'claude')],
      started: busy.map((r) => r.task.id),
    })
    expect(underfilledPools(full, NOW)).toEqual([])
    expect(asks(full)).toBe(false)
  })

})

/**
 * The desk's ruling of 6 December: an idle pool asks for work once per idle
 * stretch, through a helper and never the chat, and only when no queued row
 * fits it. The 23 September silence stands for the desk: a lane whose rows wait
 * on a full pool is not told *"there is nothing to run"*.
 */
describe('FM-US-01: an idle pool beside a full one asks once per idle stretch', () => {
  /** Claude full at 2 of 2, a Claude row waiting on it, and Codex idle with no row it can run. */
  const waiting = state({ queue: [...CLAUDE_FULL.map((r) => r.task), row('waits', 'claude')] })

  let seq = 0
  const fold = (s: RunState, draft: EventDraft): RunState => {
    seq += 1
    return reduce(s, { ...draft, id: eventId(String(seq).padStart(12, '0')) } as Event)
  }
  const ORIGIN = { kind: 'core', rule: ruleId('fm-us-01') } as const
  const askedFor = (s: RunState, pool: string) => fold(s, {
    at: NOW, kind: 'prompt.sent', prompt: 'queue-empty', to: agentName('nova-helper-queue-empty'),
    slots: { idlePool: pool }, origin: ORIGIN, causedBy: null,
  })

  it('asks once when one pool is full, a row waits on it, and no queued row fits the idle pool', () => {
    expect(idlePoolAsks(waiting, NOW)).toEqual(['codex'])
  })

  it('does not ask again in the same idle stretch, but asks again after the pool has worked and gone idle', () => {
    const asked = askedFor(waiting, 'codex')
    expect(idlePoolAsks(asked, NOW)).toEqual([])
    const fed = fold(asked, { at: NOW, kind: 'queue.loaded', tasks: [...asked.queue, row('x1', 'codex')], origin: ORIGIN, causedBy: null })
    const working = fold(fed, {
      at: NOW, kind: 'task.started', task: taskId('x1'), pane: paneId('x1:pane'), model: null, effort: null, pool: 'codex', origin: ORIGIN, causedBy: null,
    })
    expect(idlePoolAsks(working, NOW)).toEqual([])
    const idleAgain = fold(working, {
      at: NOW, kind: 'task.abandoned', task: taskId('x1'), why: 'pane-closed', lastSignal: { kind: 'went-working', at: NOW }, origin: ORIGIN, causedBy: null,
    })
    expect(idlePoolAsks(idleAgain, NOW)).toEqual(['codex'])
  })

  it('(control) does not ask when a queued row fits the idle pool', () => {
    const fits: Task = { ...row('fits', 'codex'), agent: { model: 'gpt-5.6-luna', pool: 'codex', kind: 'codex' } }
    expect(idlePoolAsks(state({ queue: [...waiting.queue, fits] }), NOW)).toEqual([])
  })

  it('(control) the 23 September case stays silent at the desk', () => {
    expect(asks(waiting)).toBe(false)
  })

  describe('through the daemon', () => {
    let scratch = ''
    beforeEach(async () => { scratch = await mkdtemp(join(tmpdir(), 'positronic-fm-us-01-')) })
    afterEach(async () => { await rm(scratch, { recursive: true, force: true }) })

    it('sends the ask to a helper, once, and nothing to the run pane or the chat pane', async () => {
      const herdr = fakeHerdr({ nova: 'w9:p1', c1: 'w1:p1', c2: 'w2:p1' })
      const session = await nightDaemon({
        scratch, now: () => Date.UTC(2026, 8, 30, 12, 0), herdr,
        edit: (config) => { config.pools = { claude: { concurrency: 2 }, codex: { concurrency: 3 } } },
        queue: [nightRow('c1', 'claude'), nightRow('c2', 'claude'), nightRow('waits', 'claude')],
        running: [{ task: 'c1', pane: 'w1:p1', pool: 'claude' }, { task: 'c2', pane: 'w2:p1', pool: 'claude' }],
      })
      try {
        for (let tick = 0; tick < 3; tick += 1) await session.dispatch(await session.nextDecision())
        const sent = (await session.log.events()).filter((event) => event.kind === 'prompt.sent')
        expect(sent).toEqual([expect.objectContaining({ prompt: 'queue-empty', slots: expect.objectContaining({ idlePool: 'codex' }) })])
        const helper = sent[0]?.kind === 'prompt.sent' ? String(sent[0].to) : ''
        expect(helper).toMatch(/^nova-helper-/)
        expect(herdr.promptedTo()).toEqual([helper])
      } finally {
        await session.close()
      }
    })
  })
})
