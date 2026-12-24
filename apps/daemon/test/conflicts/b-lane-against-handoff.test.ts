/**
 * Conflict row B: lane against handoff (proposal 007, row B). A row handed off
 * by name is the handoff's: the run holds it while the handoff is open, and
 * takes it as finished once the handoff finishes, without ever starting it.
 *
 * The daemon's own functions run against a scratch instance state; the handoff
 * records are written by the runtime's `startHandoff` and `finish`, with a
 * stand-in harness.
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { Event, EventDraft, PaneId, RunSeed, RunState } from '../../../../packages/deciding/src/index.js'
import { EMPTY_RUN_STATE, absPath, clockFace, costPerPoint, dollars, eventId, instant, mins, paneId, percent, queueView, reduce, taskId, zone } from '../../../../packages/deciding/src/index.js'
import { abandon, chatAddress, finish, handoffRecords, integrationLanePool, startHandoff } from '../../../../packages/runtime/src/index.js'
import type { HandoffPorts } from '../../../../packages/runtime/src/index.js'
import type { EventLog } from '../../../../packages/store/src/event-log.js'
import { finishedTaskCleanup } from '../../src/finished-task.js'
import { gateHandoffRows } from '../../src/handoff-rows.js'
import { readSentinels } from '../../src/inputs.js'
import { loadQueueFiles } from '../../src/queue-loader.js'
import { scratchDaemon } from '../support/scratch-daemon.js'

const ROW = 'alpha-row'
const seed: RunSeed = {
  zone: zone('America/New_York'), rate: costPerPoint(0.39), ceiling: percent(85), deadline: null,
  concurrency: 1, idleSpan: mins(20), refill: false, recapWait: mins(10),
}
const ports: HandoffPorts = {
  harness: { start: async ({ id }) => id, stop: async () => {}, resume: async () => {} },
  reportBack: { resolver: { resolve: () => 'chat' }, deliver: async () => {} },
}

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
      const event = { ...draft, id: eventId(`b-${list.length + 1}`) } as Event
      list.push(event)
      return event
    },
    replay: async (state: RunState) => list.reduce(reduce, state),
  }
}

/** A run whose queue holds ROW, unstarted, and an instance state a handoff can write into. */
async function queuedRow() {
  scratch = await mkdtemp(join(tmpdir(), 'positronic-b-row-'))
  const state = join(scratch, 'state')
  const handoffs = join(state, 'work', 'handoffs')
  const sentinels = join(state, 'sentinels')
  await mkdir(handoffs, { recursive: true })
  const record = join(handoffs, `${ROW}.json`)
  const log = memoryLog()
  const initial: RunState = {
    ...EMPTY_RUN_STATE(seed),
    queue: [{ id: taskId(ROW), budget: dollars(1), minutes: mins(5), lock: null, brief: 'Do alpha.', cwd: absPath(scratch) }],
  }
  const closes: Array<[string, PaneId | undefined]> = []
  const replay = async () => log.replay(initial)
  // Whether the handoff's agent is still in Herdr, or the error asking gives.
  const agent: { there: boolean | Error } = { there: false }
  const gate = async () => gateHandoffRows({
    state: await replay(), log, handoffs, now: instant(Date.now()),
    hasAgent: async () => { if (agent.there instanceof Error) throw agent.there; return agent.there },
  })
  const pass = async () => readSentinels(log, await replay(), {
    sentinelsDir: sentinels, handoffsDir: handoffs, now: instant(Date.now()),
    afterSeen: finishedTaskCleanup(async (name, pane) => { closes.push([name, pane]) }),
  })
  const handOff = () => startHandoff({
    id: ROW, recordPath: record, repo: scratch!, harness: 'codex', ask: 'Do alpha.', stops: [],
    returnAddress: chatAddress('nova'), integrationLane: 'nova-codex',
    model: { requested: null, resolved: null, resolution: 'unresolved' }, pool: integrationLanePool('nova-codex', null),
  }, ports)
  const finishIt = () => finish(record, { outcome: 'Did alpha.', next: null, produced: [] }, ports, state)
  const held = async () => (await replay()).heldRows?.map((row) => String(row.task)) ?? []
  const kindOfRow = async () => queueView(await replay()).find((row) => String(row.task.id) === ROW)?.kind
  /** The night lane started ROW and gave it up, before anyone handed it off. */
  const laneGaveUp = async () => {
    const event = { at: instant(Date.now()), origin: { kind: 'schedule' as const }, causedBy: null, task: taskId(ROW) }
    await log.append({ ...event, kind: 'task.started', pane: paneId('pane-lane'), model: null, effort: null })
    await log.append({ ...event, kind: 'task.abandoned', why: 'pane-closed', lastSignal: { kind: 'went-working', at: instant(Date.now()) } })
  }
  return { log, record, gate, pass, handOff, finishIt, held, kindOfRow, closes, replay, agent, laneGaveUp }
}

describe('B: a row a handoff finishes is finished', () => {
  it('holds a queued row while a handoff has it, and releases it when the handoff is abandoned', async () => {
    const run = await queuedRow()
    await run.handOff()

    expect(await run.gate()).toBe(true)
    expect(await run.held()).toEqual([ROW])
    expect(await run.gate()).toBe(false)

    await abandon(run.record)
    expect(await run.gate()).toBe(true)
    expect(await run.held()).toEqual([])
  })

  it('takes the finished handoff as the row finishing, with no start and no pane closed', async () => {
    const run = await queuedRow()
    await run.handOff()
    await run.pass()
    expect(await run.kindOfRow()).toBe('pending')

    await run.finishIt()
    // The handoff can finish between the tick's input read and its gates: the hold must still stand.
    await run.gate()
    expect(await run.held()).toEqual([ROW])

    await run.pass()
    await run.pass()
    expect(await run.kindOfRow()).toBe('resolved')
    expect(run.log.list.filter((event) => event.kind === 'sentinel.seen')).toHaveLength(1)
    expect((await run.replay()).world.finished).toContain(ROW)
    // The handoff's pane is its own; the run closes only panes it opened.
    expect(run.closes).toEqual([])
    await run.gate()
    expect(await run.held()).toEqual([])
  })

  // Its agent has the row's name, so a start would hand the row's brief to it.
  it('keeps the row held after an abandon until the handoff agent is gone from Herdr', async () => {
    const run = await queuedRow()
    await run.handOff()
    await run.gate()
    await abandon(run.record)

    run.agent.there = true
    await run.gate()
    expect(await run.held()).toEqual([ROW])
    run.agent.there = new Error('Herdr did not answer')
    await run.gate()
    expect(await run.held()).toEqual([ROW])

    run.agent.there = false
    await run.gate()
    expect(await run.held()).toEqual([])
  })

  it('takes a finished handoff for a row the lane had started and given up, with no fault and no pane closed', async () => {
    const run = await queuedRow()
    await run.laneGaveUp()
    await run.handOff()
    await run.finishIt()

    await run.pass()
    await run.pass()

    expect(run.log.list.filter((event) => event.kind === 'fault.raised')).toEqual([])
    expect(run.log.list.filter((event) => event.kind === 'sentinel.seen')).toHaveLength(1)
    expect(run.closes).toEqual([])
  })

})

describe('B: a row a handoff has, when the handoff does not finish it cleanly', () => {
  it('leaves the sentinel of a finish that has not written its record yet', async () => {
    const run = await queuedRow()
    await run.laneGaveUp()
    await run.handOff()
    await run.finishIt()
    // As `handoff finish` leaves it between its two writes: a sentinel, and a record still working.
    const done = await readFile(run.record, 'utf8')
    await writeFile(run.record, JSON.stringify({ ...JSON.parse(done) as object, state: 'working', finishedAt: null }))
    await run.pass()
    expect(run.log.list.filter((event) => event.kind === 'fault.raised')).toEqual([])
    expect(run.log.list.filter((event) => event.kind === 'sentinel.seen')).toEqual([])

    await writeFile(run.record, done)
    await run.pass()
    expect(run.log.list.filter((event) => event.kind === 'sentinel.seen')).toHaveLength(1)
  })

  it('holds a row whose handoff record cannot be read', async () => {
    const run = await queuedRow()
    await writeFile(run.record, 'not json')

    await run.gate()

    expect(await run.held()).toEqual([ROW])
  })

  it('does not take a sentinel for an unstarted row with no finished handoff', async () => {
    const run = await queuedRow()
    await run.handOff()
    await run.finishIt()
    await rm(run.record)

    await run.pass()

    expect(await run.kindOfRow()).toBe('pending')
  })

  it('does not load a row from the queue folder that a handoff already finished', async () => {
    scratch = await mkdtemp(join(tmpdir(), 'positronic-b-queue-'))
    const handoffs = join(scratch, 'state', 'work', 'handoffs')
    await mkdir(handoffs, { recursive: true })
    await mkdir(join(scratch, 'queue', 'night'), { recursive: true })
    await writeFile(join(scratch, 'queue', 'night', 'rows.json'), JSON.stringify([
      { name: ROW, brief: 'Do alpha.', cwd: scratch, budget_minutes: 5 },
      { name: 'beta-row', brief: 'Do beta.', cwd: scratch, budget_minutes: 5, preconditions: [{ kind: 'after', tasks: [ROW] }] },
    ]))
    const record = join(handoffs, `${ROW}.json`)
    await startHandoff({
      id: ROW, recordPath: record, repo: scratch, harness: 'codex', ask: 'Do alpha.', stops: [],
      returnAddress: chatAddress('nova'), integrationLane: 'nova-codex',
      model: { requested: null, resolved: null, resolution: 'unresolved' }, pool: integrationLanePool('nova-codex', null),
    }, ports)
    await finish(record, { outcome: 'Did alpha.', next: null, produced: [] }, ports, join(scratch, 'state'))
    const old = await handoffRecords.read(record)
    if (old === null) throw new Error('missing finished fixture')
    await handoffRecords.write(join(handoffs, 'unrelated.json'), { ...old, id: 'unrelated' })
    const read = vi.spyOn(handoffRecords, 'read')
    const log = memoryLog()

    const loaded = await loadQueueFiles(log, EMPTY_RUN_STATE(seed), {
      folder: scratch, lane: 'night', home: scratch, handoffs, now: instant(Date.now()),
    })

    const paths = read.mock.calls.map(([path]) => path)
    read.mockRestore()
    expect(paths).toEqual([record, join(handoffs, 'beta-row.json')])
    expect(loaded.state.queue.map((task) => String(task.id))).toEqual(['beta-row'])
    expect(loaded.state.queue[0]?.preconditions ?? []).toEqual([])
    const refused = log.list.find((event) => event.kind === 'queue.rowRefused')
    expect(refused).toMatchObject({ row: ROW })
    expect(JSON.stringify(refused)).toContain(`has a done record at ${record}`)
    expect(await readFile(record, 'utf8')).toContain('"done"')
  })
})

describe('B: a row a handoff has, at the daemon entry point', () => {
  // The weekly route names its row outright, so `decide` never gets to pass over a held one.
  it('refuses a proposed start of the row, as the weekly route makes one', async () => {
    const daemon = await scratchDaemon('handoff-proposed')
    try {
      for (const id of [ROW, 'beta-row']) {
        await daemon.add({ id, budget: 1, minutes: 5, lock: null, cwd: daemon.folder, brief: `Do ${id}.`, agent: { kind: 'claude' } })
      }
      await daemon.session.readInputs()
      const handoffs = join(daemon.scratch, 'state', 'positronic', 'nova', 'work', 'handoffs')
      await mkdir(handoffs, { recursive: true })
      await startHandoff({
        id: ROW, recordPath: join(handoffs, `${ROW}.json`), repo: daemon.folder, harness: 'codex', ask: 'Do alpha.', stops: [],
        returnAddress: chatAddress('nova'), integrationLane: 'nova-codex',
        model: { requested: null, resolved: null, resolution: 'unresolved' }, pool: integrationLanePool('nova-codex', null),
      }, ports)
      const now = instant(daemon.clock())
      await daemon.session.log.append({
        kind: 'window.read', at: now,
        readings: [{
          kind: 'reading', percent: percent(20), resetFace: clockFace('3:00am'), readAt: now,
          source: paneId('w1:p1'), paneState: 'working', instrument: 'payload', weekPercent: null,
        }],
      })

      const admitted = await daemon.session.admit({
        phase: 'dispatching', events: [],
        commands: [{ kind: 'start-task', task: taskId(ROW) }, { kind: 'start-task', task: taskId('beta-row') }] as never,
      })

      expect(admitted.commands.flatMap((command) => (command.kind === 'start-task' ? [String(command.task)] : []))).toEqual(['beta-row'])
    } finally {
      await daemon.close()
    }
  })
})
