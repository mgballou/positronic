import { mkdir, readdir, rename, rmdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  deliverReports,
  finish,
  handoffRecords,
  HandoffHarnessFailed,
  HandoffRefused,
  HandoffUnrecorded,
  integrationLanePool,
  RecordUnreadable,
  repository,
  resume,
  retry,
  startHandoff,
  stopAt,
  type StartHandoffRequest,
} from '../src/index.js'
import { useRoot } from './helpers.js'
import { fakePorts } from './fixtures/handoff/fake-harness.js'

const box = useRoot()
const path = (): string => join(box.root, 'handoff.json')

const request = (overrides: Partial<StartHandoffRequest> = {}): StartHandoffRequest => ({
  id: 'h-day-job',
  recordPath: path(),
  repo: '/tmp/project',
  harness: 'cursor',
  ask: 'Implement the ticket',
  stops: ['spec', 'review'],
  returnAddress: { role: 'chat', instance: 'day-job' },
  integrationLane: 'day',
  model: { requested: null, resolved: null, resolution: 'unresolved' },
  pool: integrationLanePool('day', null),
  ...overrides,
})

const result = { outcome: 'Built the ticket and opened PR 12', next: null, produced: [] }

describe('handoff lifecycle', () => {
  it('runs the day-job lifecycle through two stops, a moved chat pane and a durable result', async () => {
    const ports = fakePorts()
    const { record: started } = await startHandoff(request(), ports)
    expect(started).toMatchObject({ state: 'working', origin: 'handoff', brief: 'Implement the ticket' })
    expect(started.handoff.sessionId).toBe('session-1')

    const atSpec = await stopAt(path(), 'spec', ports)
    expect(atSpec).toMatchObject({ state: 'needs-person', handoff: { atStop: 'spec' } })
    expect(ports.reportBack.delivered).toEqual([{ pane: 'pane-1', body: expect.stringContaining('stop spec') }])

    await resume(path(), 'Split the migration out', ports)

    ports.reportBack.pane = 'pane-7'
    await stopAt(path(), 'review', ports)
    expect(ports.reportBack.delivered[1]).toEqual({ pane: 'pane-7', body: expect.stringContaining('stop review') })

    const resumed = await resume(path(), 'Address the two review comments', ports)
    expect(resumed.handoff).toMatchObject({ completedStops: ['spec', 'review'], atStop: null })

    const finished = await finish(path(), { ...result, cost: { dollars: 1.25, tokens: 4000 } }, ports, join(box.root, 'state'))
    expect(finished).toMatchObject({ state: 'done', cost: { dollars: 1.25, tokens: 4000 } })
    expect(finished.sentinel).not.toBeNull()
    expect(await repository('sentinel').read(finished.sentinel ?? '')).toMatchObject({
      task: 'h-day-job', status: 'done', outcome: result.outcome,
      checks: [],
    })
    expect(finished.sentinel).toBe(join(box.root, 'state', 'sentinels', 'h-day-job.json'))
    expect(ports.reportBack.delivered[2]).toEqual({ pane: 'pane-7', body: expect.stringContaining(result.outcome) })
    expect(finished.handoff.reports.every((report) => report.deliveredAt !== null)).toBe(true)

    expect(ports.harness.calls).toEqual([
      { operation: 'start', repo: '/tmp/project', ask: 'Implement the ticket', stops: ['spec', 'review'] },
      { operation: 'stop', sessionId: 'session-1', stop: 'spec' },
      { operation: 'resume', sessionId: 'session-1', reply: 'Split the migration out' },
      { operation: 'stop', sessionId: 'session-1', stop: 'review' },
      { operation: 'resume', sessionId: 'session-1', reply: 'Address the two review comments' },
    ])
  })

  it('writes a record the canonical work-record repository reads', async () => {
    const ports = fakePorts()
    await startHandoff(request(), ports)
    await stopAt(path(), 'spec', ports)

    const canonical = await repository('workRecord').read(path())
    expect(canonical).toEqual(await handoffRecords.read(path()))
  })

  it('refuses a different work origin through the handoff reader', async () => {
    await repository('workRecord').write(path(), {
      id: 'run-1', origin: 'run', repo: '/tmp/project', brief: 'Run work', harness: 'codex',
      integrationLane: null, model: { requested: null, resolved: null, resolution: 'unresolved' },
      returnAddress: null, state: 'queued', createdAt: '2026-10-10T01:00:00-04:00',
      cost: { dollars: null, tokens: null }, sentinel: null,
    })

    await expect(handoffRecords.read(path())).rejects.toBeInstanceOf(RecordUnreadable)
  })

  it('refuses a malformed handoff record before lifecycle work', async () => {
    await writeFile(path(), JSON.stringify({
      id: 'handoff-1', origin: 'handoff', repo: '/tmp/project', brief: 'Handoff', harness: 'codex',
      integrationLane: 'day', model: { requested: null, resolved: null, resolution: 'unresolved' },
      returnAddress: { role: 'chat', instance: 'day-job' }, state: 'working',
      createdAt: '2026-10-10T01:00:00-04:00', cost: { dollars: null, tokens: null }, sentinel: null,
    }))

    await expect(stopAt(path(), 'review', fakePorts())).rejects.toBeInstanceOf(RecordUnreadable)
  })

})

it('refuses a standalone retry while the original launch owns a queued record', async () => {
  const ports = fakePorts()
  let entered!: () => void
  const launching = new Promise<void>((resolve) => { entered = resolve })
  let release!: () => void
  const released = new Promise<void>((resolve) => { release = resolve })
  const start = ports.harness.start
  let launches = 0
  ports.harness.start = async (launch) => {
    launches += 1
    if (launches === 1) {
      entered()
      await released
    }
    return start(launch)
  }
  const original = startHandoff(request(), ports)
  await launching
  try {
    await expect(retry(path(), ports)).rejects.toThrow('already queued for launch')
  } finally {
    release()
    await original
  }
  expect(launches).toBe(1)
})

describe('handoff claims', () => {
  it('claims the record before launching, so a duplicate start never launches', async () => {
    const ports = fakePorts()
    const both = await Promise.allSettled([startHandoff(request(), ports), startHandoff(request(), ports)])

    expect(both.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1)
    expect(both.filter((outcome) => outcome.status === 'rejected')).toHaveLength(1)
    expect(ports.harness.calls.filter((call) => call.operation === 'start')).toHaveLength(1)
  })

  it('refuses invalid input before launching and leaves no record', async () => {
    const ports = fakePorts()
    await expect(startHandoff(request({ repo: 'relative/project' }), ports)).rejects.toThrow(/repo/)
    expect(ports.harness.calls).toEqual([])
    expect(await readdir(box.root)).toEqual([])
  })

  it('records a failed launch durably, reports it, and retries it', async () => {
    const ports = fakePorts()
    ports.harness.failNext('start')
    await expect(startHandoff(request(), ports)).rejects.toBeInstanceOf(HandoffHarnessFailed)

    const failed = await handoffRecords.read(path())
    expect(failed).toMatchObject({
      state: 'needs-person',
      handoff: { sessionId: null, failure: { operation: 'start', attempts: 1 } },
    })
    expect(ports.reportBack.delivered).toEqual([{ pane: 'pane-1', body: expect.stringContaining('start failed') }])

    const recovered = await retry(path(), ports)
    expect(recovered).toMatchObject({ state: 'working', handoff: { sessionId: 'session-1', failure: null } })
  })

  it('persists an unverified readiness result while the handoff is working', async () => {
    const ports = fakePorts()
    ports.harness.start = async () => ({ sessionId: 'session-unverified', readiness: 'unverified' })

    const { record } = await startHandoff(request(), ports)
    expect(record).toMatchObject({ state: 'working', handoff: { readiness: 'unverified', sessionId: 'session-unverified' } })
    expect(await handoffRecords.read(path())).toMatchObject({ handoff: { readiness: 'unverified' } })
  })

  it('persists a blocked readiness result and reports that a person is needed', async () => {
    const ports = fakePorts()
    ports.harness.start = async () => ({ sessionId: 'session-blocked', readiness: 'blocked', detail: 'Cursor sign-in required' })

    const { record } = await startHandoff(request(), ports)
    expect(record).toMatchObject({
      state: 'needs-person',
      handoff: {
        readiness: 'blocked', sessionId: 'session-blocked',
        failure: { operation: 'start', reason: 'Cursor sign-in required', attempts: 1 },
      },
    })
    expect(ports.reportBack.delivered).toEqual([{ pane: 'pane-1', body: expect.stringContaining('is blocked') }])

    const retried = await retry(path(), ports)
    expect(retried.handoff.failure).toMatchObject({ operation: 'start', attempts: 2 })
    expect(retried.handoff.readiness).toBe('blocked')
  })

  it('does not record a named stop when Herdr reports the agent is blocked', async () => {
    const ports = fakePorts()
    await startHandoff(request(), ports)
    ports.harness.stop = async () => { throw new Error('Herdr reports the agent is blocked') }

    await expect(stopAt(path(), 'spec', ports)).rejects.toBeInstanceOf(HandoffHarnessFailed)
    expect(await handoffRecords.read(path())).toMatchObject({
      state: 'needs-person',
      handoff: { atStop: null, completedStops: [], failure: { operation: 'stop', reason: 'Herdr reports the agent is blocked' } },
    })
  })

  it('names the live session when the record cannot be written after launch', async () => {
    const ports = fakePorts()
    const { start } = ports.harness
    const saved = `${path()}.queued`
    // A directory at the destination refuses the final rename even for root.
    ports.harness.start = async (launch) => {
      await rename(path(), saved)
      await mkdir(path())
      return start(launch)
    }
    try {
      const thrown = await startHandoff(request(), ports).catch((error: unknown) => error)
      expect(thrown).toBeInstanceOf(HandoffUnrecorded)
      expect((thrown as HandoffUnrecorded).sessionId).toBe('session-1')
    } finally {
      await rmdir(path())
      await rename(saved, path())
    }
    expect(await handoffRecords.read(path())).toMatchObject({ state: 'queued', handoff: { sessionId: null } })
  })

})

describe('handoff report-backs and admission', () => {
  it('keeps an undelivered report-back durable and delivers it once the chat has a pane', async () => {
    const ports = fakePorts()
    await startHandoff(request(), ports)
    ports.reportBack.pane = null

    const stopped = await stopAt(path(), 'spec', ports)
    expect(stopped.handoff.reports).toMatchObject([{ event: 'stop', deliveredAt: null, attempts: 1 }])
    expect(ports.reportBack.delivered).toEqual([])

    ports.reportBack.pane = 'pane-2'
    const delivered = await deliverReports(path(), ports.reportBack)
    expect(delivered.handoff.reports).toMatchObject([{ event: 'stop', attempts: 2 }])
    expect(delivered.handoff.reports[0]?.deliveredAt).not.toBeNull()
    expect(ports.reportBack.delivered).toEqual([{ pane: 'pane-2', body: expect.stringContaining('stop spec') }])
  })

  it('admits the handoff to its integration lane before launching', async () => {
    const ports = fakePorts()
    // Spend readings arrive after admission, so a lane can stand past its budget.
    const spent = {
      lane: 'day',
      budgetDollars: 5,
      records: [{
        id: 'night-row', origin: 'run', repo: '/tmp/other', brief: 'Earlier work', harness: 'codex',
        integrationLane: 'day', model: { requested: null, resolved: null, resolution: 'unresolved' },
        returnAddress: null, state: 'done', createdAt: '2026-10-20T01:00:00Z',
        cost: { dollars: 6, tokens: null }, sentinel: null,
      }],
    } as const

    await expect(startHandoff(request({ pool: spent }), ports)).rejects.toThrow(HandoffRefused)
    await expect(startHandoff(request({ pool: integrationLanePool('night', null) }), ports)).rejects.toThrow(/wrong-lane/)
    expect(ports.harness.calls).toEqual([])
    expect(await readdir(box.root)).toEqual([])

    const { record, pool } = await startHandoff(request({ pool: integrationLanePool('day', 5) }), ports)
    expect(record.integrationLane).toBe('day')
    expect(pool.records.map((admitted) => admitted.id)).toEqual(['h-day-job'])
  })

})

describe('handoff results and failures', () => {
  it('refuses to finish without a result or while the agent waits at a stop', async () => {
    const ports = fakePorts()
    await startHandoff(request(), ports)
    await expect(finish(path(), { ...result, outcome: '' }, ports, join(box.root, 'state'))).rejects.toThrow(/outcome/)

    await stopAt(path(), 'spec', ports)
    await expect(finish(path(), result, ports, join(box.root, 'state'))).rejects.toThrow(/stop spec/)
    expect(await handoffRecords.read(path())).toMatchObject({ state: 'needs-person', sentinel: null })
  })

  it('records a failed resume with its reply, then retries the same session', async () => {
    const ports = fakePorts()
    await startHandoff(request(), ports)
    await stopAt(path(), 'spec', ports)

    ports.harness.failNext('resume')
    await expect(resume(path(), 'Approved', ports)).rejects.toBeInstanceOf(HandoffHarnessFailed)
    expect(await handoffRecords.read(path())).toMatchObject({
      state: 'needs-person',
      handoff: { atStop: 'spec', failure: { operation: 'resume', reply: 'Approved', attempts: 1 } },
    })
    expect(ports.reportBack.delivered.at(-1)?.body).toContain('resume failed')

    const recovered = await retry(path(), ports)
    expect(recovered).toMatchObject({
      state: 'working',
      handoff: { atStop: null, lastReply: 'Approved', failure: null, sessionId: 'session-1' },
    })
    expect(ports.harness.calls.filter((call) => call.operation === 'resume')).toHaveLength(2)
  })

  it('refuses to resume a finished handoff', async () => {
    const ports = fakePorts()
    await startHandoff(request({ stops: ['spec'] }), ports)
    await finish(path(), result, ports, join(box.root, 'state'))

    await expect(resume(path(), 'Too late', ports)).rejects.toThrow(/finished/)
    expect(ports.harness.calls.filter((call) => call.operation === 'resume')).toEqual([])
  })
})
