import { describe, expect, it } from 'vitest'

import type { Origin, QueueEdit, QueuedTask, Task } from '../src/queue.js'
import { applyEdit, matches, preconditionsOf } from '../src/queue.js'
import {
  dollars,
  instant,
  lockId,
  mins,
  paneId,
  sessionId,
  sourceId,
  taskId,
} from '../src/primitives.js'

const HER: Origin = { kind: 'agent', session: sessionId('s-1') }
const GPU = lockId('gpu')

const task = (id: string, over: Partial<Task> = {}): Task => ({
  id: taskId(id),
  budget: dollars(14),
  minutes: mins(120),
  lock: null,
  brief: 'queue/briefs/x.md',
  ...over,
})

const pending = (id: string): QueuedTask => ({ kind: 'pending', task: task(id) })

const running = (id: string): QueuedTask => ({
  kind: 'running',
  task: task(id),
  pane: paneId('wA:p1'),
  since: instant(0),
})

const resolved = (id: string): QueuedTask => ({
  kind: 'resolved',
  task: task(id),
  completion: { kind: 'never-started' },
})

const add = (id: string): QueueEdit => ({ kind: 'add', task: task(id), origin: HER })

describe('preconditions', () => {
  it('default to always when a task names none', () => {
    expect(preconditionsOf(task('a'))).toEqual([{ kind: 'always' }])
  })

  it('are whatever the task named when it named some', () => {
    const t = task('a', { preconditions: [{ kind: 'file-exists', glob: 'assets/*.png' }] })
    expect(preconditionsOf(t)).toEqual([{ kind: 'file-exists', glob: 'assets/*.png' }])
  })
})

describe('adding', () => {
  it('appends a pending task', () => {
    const out = applyEdit([], add('a'))
    expect(out.kind === 'applied' ? out.queue.map((q) => q.kind) : null).toEqual(['pending'])
  })

  it('refuses a task already queued', () => {
    const out = applyEdit([pending('a')], add('a'))
    expect(out.kind === 'rejected' ? out.why : null).toBe('already-queued')
  })

  // A control-file add meets the role-link rule a queue file's row meets.
  it('refuses a row whose agent names a role and no model', () => {
    const roleOnly = { ...add('a'), task: task('a', { agent: { kind: 'claude', role: 'reviewer' } }) } as QueueEdit
    const out = applyEdit([], roleOnly)
    expect(out.kind === 'rejected' ? [out.why, out.detail] : null)
      .toEqual(['role-without-model', 'agent.role "reviewer" names no model, and nothing resolves a role to a model at start'])
    const withModel = { ...add('a'), task: task('a', { agent: { kind: 'claude', role: 'reviewer', model: 'claude-sonnet-5-5' } }) } as QueueEdit
    expect(applyEdit([], withModel).kind).toBe('applied')
  })
})

describe('amending', () => {
  const amend: QueueEdit = {
    kind: 'amend',
    task: taskId('a'),
    patch: { budget: dollars(30) },
    origin: HER,
  }

  it('changes a pending task', () => {
    const out = applyEdit([pending('a')], amend)
    expect(out.kind === 'applied' ? out.queue[0]?.task.budget : null).toBe(30)
  })

  it('refuses a running task', () => {
    const out = applyEdit([running('a')], amend)
    expect(out.kind === 'rejected' ? out.why : null).toBe('already-running')
  })

  it('refuses a resolved task', () => {
    const out = applyEdit([resolved('a')], amend)
    expect(out.kind === 'rejected' ? out.why : null).toBe('already-resolved')
  })

  it('refuses a task that is not queued at all', () => {
    const out = applyEdit([], amend)
    expect(out.kind === 'rejected' ? out.why : null).toBe('not-queued')
  })

  it('leaves fields the patch did not name', () => {
    const out = applyEdit([pending('a')], amend)
    expect(out.kind === 'applied' ? out.queue[0]?.task.minutes : null).toBe(mins(120))
  })

  it('takes a lock away when the patch says null', () => {
    const withLock: QueuedTask = { kind: 'pending', task: task('a', { lock: GPU }) }
    const out = applyEdit([withLock], {
      kind: 'amend',
      task: taskId('a'),
      patch: { lock: null },
      origin: HER,
    })
    expect(out.kind === 'applied' ? out.queue[0]?.task.lock : undefined).toBeNull()
  })

  // an amend sets a row's plan, and null takes it off.
  it('sets and clears a plan', () => {
    const set = applyEdit([pending('a')], { kind: 'amend', task: taskId('a'), patch: { planMinutes: mins(30) }, origin: HER })
    const planned = set.kind === 'applied' ? set.queue : []
    expect(planned[0]?.task.planMinutes).toBe(mins(30))
    const cleared = applyEdit(planned, { kind: 'amend', task: taskId('a'), patch: { planMinutes: null }, origin: HER })
    expect(cleared.kind === 'applied' ? cleared.queue[0]?.task : null).not.toHaveProperty('planMinutes')
  })

  // An amend that leaves a role with no model is refused, and the queued row stays as it was.
  it('refuses a patch that gives the row a role and no model', () => {
    const roleOnly = { kind: 'amend', task: taskId('a'), patch: { agent: { kind: 'claude', role: 'reviewer' } }, origin: HER } as QueueEdit
    const out = applyEdit([pending('a')], roleOnly)
    expect(out.kind === 'rejected' ? out.why : null).toBe('role-without-model')
  })
})

describe('dropping', () => {
  const drop: QueueEdit = { kind: 'drop', task: taskId('a'), why: 'superseded', origin: HER }

  it('removes a pending task', () => {
    const out = applyEdit([pending('a'), pending('b')], drop)
    expect(out.kind === 'applied' ? out.queue.map((q) => q.task.id) : null).toEqual([
      taskId('b'),
    ])
  })

  it('refuses a running task', () => {
    const out = applyEdit([running('a')], drop)
    expect(out.kind === 'rejected' ? out.why : null).toBe('already-running')
  })
})

describe('reordering', () => {
  it('puts the queue in the order given', () => {
    const out = applyEdit([pending('a'), pending('b')], {
      kind: 'reorder',
      order: [taskId('b'), taskId('a')],
      origin: HER,
    })
    expect(out.kind === 'applied' ? out.queue.map((q) => q.task.id) : null).toEqual([
      taskId('b'),
      taskId('a'),
    ])
  })

  it('refuses an order that does not cover the queue', () => {
    const out = applyEdit([pending('a'), pending('b')], {
      kind: 'reorder',
      order: [taskId('b')],
      origin: HER,
    })
    expect(out.kind === 'rejected' ? out.why : null).toBe('order-does-not-cover-the-queue')
  })

  it('refuses an order naming a task that is not queued', () => {
    const out = applyEdit([pending('a'), pending('b')], {
      kind: 'reorder',
      order: [taskId('b'), taskId('c')],
      origin: HER,
    })
    expect(out.kind === 'rejected' ? out.why : null).toBe('not-queued')
  })
})

describe('the queue is never mutated in place', () => {
  it('leaves the queue it was given alone', () => {
    const before: readonly QueuedTask[] = [pending('a')]
    applyEdit(before, add('b'))
    expect(before).toHaveLength(1)
  })
})

describe('matching a source event', () => {
  const e = { source: sourceId('path'), at: instant(0), kind: 'file-appeared', payload: null }

  it('matches anything', () => {
    expect(matches({ kind: 'any' }, e)).toBe(true)
  })

  it('matches the kind it names', () => {
    expect(matches({ kind: 'event-kind', is: 'file-appeared' }, e)).toBe(true)
  })

  it('does not match a different kind', () => {
    expect(matches({ kind: 'event-kind', is: 'process-exited' }, e)).toBe(false)
  })
})
