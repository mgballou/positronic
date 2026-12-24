import { describe, expect, it } from 'vitest'

import type { Event, RunSeed } from '../src/event.js'
import { EMPTY_RUN_STATE, replay } from '../src/event.js'
import { QUEUE_FILE_SOURCE, applyEdit, queueRowLoadWhy } from '../src/queue.js'
import {
  absPath,
  agentName,
  costPerPoint,
  dollars,
  eventId,
  instant,
  mins,
  percent,
  ruleId,
  sessionId,
  taskId,
  zone,
} from '../src/primitives.js'
import type { QueueEdit, Task } from '../src/queue.js'

const SEED: RunSeed = {
  zone: zone('America/New_York'),
  rate: costPerPoint(0.39),
  ceiling: percent(85),
  deadline: instant(1_787_486_400_000),
  concurrency: 3,
  idleSpan: mins(20),
  refill: true,
  recapWait: mins(10),
}

const task = (id: string): Task => ({
  id: taskId(id),
  budget: dollars(4),
  minutes: mins(30),
  lock: null,
  brief: `queue/briefs/${id}.md`,
})

const caused = (id: string, n: number) => ({
  id: eventId(id),
  at: instant(1_787_461_650_000 + n * 1_000),
  origin: { kind: 'core' as const, rule: ruleId('test') },
  causedBy: null,
})

const replayed = (events: readonly Event[]) => replay(events, EMPTY_RUN_STATE(SEED))

const foreignTargetRefusal = () => {
  const row = { ...task('row-a'), cwd: absPath('/repos/positronic/'), project: 'another-repo' }
  const why = queueRowLoadWhy(row)
  expect(why).toBe('foreignTarget: cwd resolves to positronic but project names another-repo')
  if (why === null) throw new Error('expected the queue reader to refuse a foreign target')

  const state = replayed([{ ...caused('refused-row', 0), kind: 'queue.rowRefused', row: row.id, why }])
  expect(state.refusedRows).toEqual([{ row: 'row-a', why }])
}

describe('queue reducer behavior', () => {
  it('remembers a refused row once even when the reader reports it again', () => {
    const refused = (n: number): Event => ({
      ...caused(`row-${n}`, n),
      kind: 'queue.rowRefused',
      row: 'not a task',
      why: 'missing brief',
    })

    const state = replayed([refused(0), refused(1)])

    expect(state.refusedRows).toEqual([{ row: 'not a task', why: 'missing brief' }])
  })

  it('surfaces a foreign target refusal through queue.rowRefused', foreignTargetRefusal)


  it('keeps load diagnostics through a failed send and starts a new notice for a changed reason', () => {
    const refusal = (n: number, why: string): Event => ({
      ...caused(`load-${n}`, n), origin: { kind: 'source', source: QUEUE_FILE_SOURCE },
      kind: 'queue.rowRefused', row: 'row-a', why,
    })
    const attempt = { prompt: 'queue-refused', to: agentName('runner') } as const
    const pending: Event[] = [
      refusal(0, 'missing brief'),
      { ...caused('admission', 1), kind: 'queue.rowRefused', row: 'row-b', why: 'at-total-cap' },
      { id: eventId('busy'), at: caused('busy', 2).at, kind: 'prompt.undelivered', ...attempt, why: 'busy' },
    ]
    expect(replayed(pending).pendingLoadRefusals).toEqual([{ row: 'row-a', why: 'missing brief' }])
    const sent: Event = { ...caused('sent', 3), kind: 'prompt.sent', ...attempt, slots: {} }
    expect(replayed([...pending, sent]).pendingLoadRefusals).toEqual([])
    const next = replayed([...pending, sent, refusal(4, 'missing cwd')])
    expect(next.pendingLoadRefusals).toEqual([{ row: 'row-a', why: 'missing cwd' }])
    expect(next.asked['queue-refused']).toBeUndefined()
  })

  it('holds a bad file only until a later read clears it', () => {
    const refused = (n: number): Event => ({
      ...caused(`file-${n}`, n),
      kind: 'queue.fileRefused',
      file: 'queue.json',
      why: 'invalid JSON',
    })

    const duplicate = replayed([refused(0), refused(1)])
    const cleared = replayed([refused(0), { ...caused('read', 1), kind: 'queue.fileRead', file: 'queue.json' }])

    expect(duplicate.unreadFiles).toEqual([{ file: 'queue.json', why: 'invalid JSON' }])
    expect(cleared.unreadFiles).toEqual([])
  })

  it('records a file edit that was ignored without applying it to the run queue', () => {
    const edit: QueueEdit = {
      kind: 'add',
      task: task('new'),
      origin: { kind: 'source', source: QUEUE_FILE_SOURCE },
    }
    const ignored = (n: number): Event => ({
      ...caused(`ignored-${n}`, n),
      kind: 'queue.editIgnored',
      edit,
      why: 'already-resolved',
    })

    const state = replayed([ignored(0), ignored(1)])

    expect(state.queue).toEqual([])
    expect(state.fileQueue).toEqual([task('new')])
    expect(state.ignoredEdits).toEqual([{ key: JSON.stringify(edit), why: 'already-resolved' }])
  })

  it('reflects a rejected file edit in the file view but leaves the accepted queue alone', () => {
    const edit: QueueEdit = {
      kind: 'add',
      task: task('new'),
      origin: { kind: 'source', source: QUEUE_FILE_SOURCE },
    }
    const state = replayed([
      {
        ...caused('rejected-edit', 0),
        origin: { kind: 'source', source: QUEUE_FILE_SOURCE },
        kind: 'queue.edited',
        edit,
        outcome: { kind: 'rejected', why: 'already-queued', detail: 'task is already queued' },
      },
    ])

    expect(state.queue).toEqual([])
    expect(state.fileQueue).toEqual([task('new')])
    expect(state.owed).toEqual([])
  })

  it('replays an applied edit only when the current queue still accepts it', () => {
    const edit: QueueEdit = {
      kind: 'add',
      task: task('new'),
      origin: { kind: 'agent', session: sessionId('writer') },
    }
    const state = replayed([
      {
        ...caused('applied-edit', 0),
        kind: 'queue.edited',
        edit,
        outcome: applyEdit([], edit),
      },
    ])

    expect(state.queue).toEqual([task('new')])
    expect(state.owed).toEqual([taskId('new')])
  })
})

describe('a resource lock', () => {
  it('reads a resource: lock as a resource, not a repository, and still checks the project', () => {
    const row = (lock: string | null, project: string | null) => ({ ...task('row-a'), cwd: absPath('/repos/positronic'), lock, project })
    expect(queueRowLoadWhy(row('resource:gpu', 'positronic'))).toBeNull()
    expect(queueRowLoadWhy(row('resource:gpu', null))).toBeNull()
    expect(queueRowLoadWhy(row('resource:gpu', 'another-repo')))
      .toBe('foreignTarget: cwd resolves to positronic but project names another-repo')
    expect(queueRowLoadWhy(row('gpu', 'positronic'))).toBe('foreignTarget: cwd resolves to positronic but lock names gpu')
  })
})

describe('a role link on an adopted row', () => {
  it('refuses a role with no model on a row outside the instance folder, which takes any lock', () => {
    const row = (agent: { role?: string; model?: string }) => ({
      ...task('row-a'),
      cwd: absPath('/work/trees/row-a'),
      lock: 'nightly',
      agent,
    })
    expect(queueRowLoadWhy(row({ role: 'reviewer', model: 'opus' }), '/work/instance')).toBeNull()
    expect(queueRowLoadWhy(row({ role: 'reviewer' }), '/work/instance'))
      .toBe('agent.role "reviewer" names no model, and nothing resolves a role to a model at start')
  })
})
