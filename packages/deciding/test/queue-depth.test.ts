import { describe, expect, it } from 'vitest'

import type { ExternalEvent, Origin, QueuedTask, Task } from '../src/queue.js'
import {
  applyEdit,
  briefPathIn,
  fileQueueAfter,
  livenessWriterOf,
  matches,
  preconditionsOf,
} from '../src/queue.js'
import {
  absPath,
  dollars,
  instant,
  lockId,
  mins,
  paneId,
  sessionId,
  sourceId,
  taskId,
} from '../src/primitives.js'

const ORIGIN: Origin = { kind: 'agent', session: sessionId('queue-depth') }
const task = (id: string, over: Partial<Task> = {}): Task => ({
  id: taskId(id),
  budget: dollars(10),
  minutes: mins(30),
  lock: null,
  brief: 'queue/briefs/task.md',
  ...over,
})
const pending = (id: string): QueuedTask => ({ kind: 'pending', task: task(id) })
const running = (id: string): QueuedTask => ({
  kind: 'running',
  task: task(id),
  pane: paneId('wA:p1'),
  since: instant(1),
})
const resolved = (id: string): QueuedTask => ({
  kind: 'resolved',
  task: task(id),
  completion: { kind: 'never-started' },
})

describe('queue task helpers', () => {
  it('returns the default, one, or several preconditions', () => {
    const one = [{ kind: 'file-exists', glob: 'assets/*.png' }] as const
    const several = [
      { kind: 'after', tasks: [taskId('first')] },
      { kind: 'signal', source: sourceId('ci'), match: { kind: 'event-kind', is: 'passed' } },
    ] as const

    expect(preconditionsOf(task('none'))).toEqual([{ kind: 'always' }])
    expect(preconditionsOf(task('one', { preconditions: one }))).toBe(one)
    expect(preconditionsOf(task('several', { preconditions: several }))).toBe(several)
  })

  it('finds only a direct task liveness marker', () => {
    expect(livenessWriterOf({ kind: 'file-exists', glob: 'var/liveness/build-check.json' })).toBe(
      'build-check',
    )
    expect(livenessWriterOf({ kind: 'always' })).toBeNull()
    expect(livenessWriterOf({ kind: 'after', tasks: [taskId('a')] })).toBeNull()
    expect(
      livenessWriterOf({
        kind: 'signal',
        source: sourceId('ci'),
        match: { kind: 'any' },
      }),
    ).toBeNull()
    expect(livenessWriterOf({ kind: 'file-exists', glob: 'var/liveness/a/b.json' })).toBeNull()
    expect(livenessWriterOf({ kind: 'file-exists', glob: 'var/liveness/a.json.bak' })).toBeNull()
  })

  it('resolves relative, absolute, and escaping brief strings', () => {
    expect(briefPathIn(absPath('/repo///'), 'queue/briefs/task.md')).toBe(
      '/repo/queue/briefs/task.md',
    )
    expect(briefPathIn(absPath('/repo'), '/shared/task.md')).toBe('/shared/task.md')
    expect(briefPathIn(absPath('/repo'), '../outside/task.md')).toBe('/repo/../outside/task.md')
  })
})

describe('file queue edits', () => {
  it('replaces a matching id when adding and appends a new id', () => {
    const before = [task('a'), task('b')]
    const replacement = task('a', { brief: 'replacement.md' })
    const afterReplace = fileQueueAfter(before, { kind: 'add', task: replacement, origin: ORIGIN })
    const afterAppend = fileQueueAfter(before, { kind: 'add', task: task('c'), origin: ORIGIN })

    expect(afterReplace).toEqual([task('b'), replacement])
    expect(afterAppend.map((row) => row.id)).toEqual([taskId('a'), taskId('b'), taskId('c')])
  })

  it('amends fields, retains omitted fields, and removes optional fields with null', () => {
    const original = task('a', {
      project: 'old-project',
      class: 'old-class',
      agent: { kind: 'claude', model: 'sonnet' },
      pools: ['old-pool'],
      fragments: ['film'],
    })
    const amended = fileQueueAfter([original], {
      kind: 'amend',
      task: taskId('a'),
      patch: {
        budget: dollars(25),
        minutes: mins(60),
        lock: lockId('gpu'),
        cwd: absPath('/workspace'),
        preconditions: [{ kind: 'always' }],
        brief: '/brief.md',
        project: 'new-project',
        class: 'new-class',
        agent: { kind: 'codex', model: 'gpt' },
        pools: ['new-pool'],
        fragments: ['game-code'],
      },
      origin: ORIGIN,
    })[0]

    expect(amended).toMatchObject({
      budget: 25,
      minutes: mins(60),
      lock: 'gpu',
      cwd: '/workspace',
      preconditions: [{ kind: 'always' }],
      brief: '/brief.md',
      project: 'new-project',
      class: 'new-class',
      agent: { kind: 'codex', model: 'gpt' },
      pools: ['new-pool'],
      fragments: ['game-code'],
    })

    const cleared = fileQueueAfter([original], {
      kind: 'amend',
      task: taskId('a'),
      patch: { project: null, class: null, agent: null, pools: null, fragments: null },
      origin: ORIGIN,
    })[0]
    expect(cleared).not.toHaveProperty('project')
    expect(cleared).not.toHaveProperty('class')
    expect(cleared).not.toHaveProperty('agent')
    expect(cleared).not.toHaveProperty('pools')
    expect(cleared).not.toHaveProperty('fragments')
  })

  it('drops a task and reorders named rows while leaving other rows in place', () => {
    const rows = [task('a'), task('unranked'), task('b')]
    expect(
      fileQueueAfter(rows, {
        kind: 'drop',
        task: taskId('unranked'),
        why: 'removed',
        origin: ORIGIN,
      }),
    ).toEqual([rows[0], rows[2]])
    expect(
      fileQueueAfter(rows, {
        kind: 'reorder',
        order: [taskId('b'), taskId('a')],
        origin: ORIGIN,
      }).map((row) => row.id),
    ).toEqual([taskId('b'), taskId('unranked'), taskId('a')])
  })
})

describe('run queue edits', () => {
  it('rejects dropping resolved or missing tasks', () => {
    expect(
      applyEdit([resolved('a')], {
        kind: 'drop',
        task: taskId('a'),
        why: 'finished',
        origin: ORIGIN,
      }),
    ).toMatchObject({ kind: 'rejected', why: 'already-resolved' })
    expect(
      applyEdit([], { kind: 'drop', task: taskId('missing'), why: 'gone', origin: ORIGIN }),
    ).toMatchObject({ kind: 'rejected', why: 'not-queued' })
  })

  it('reorders all queue states and rejects an overlong or unknown order', () => {
    const rows = [pending('a'), running('b'), resolved('c')]
    const reordered = applyEdit(rows, {
      kind: 'reorder',
      order: [taskId('c'), taskId('a'), taskId('b')],
      origin: ORIGIN,
    })
    expect(reordered.kind === 'applied' ? reordered.queue : null).toEqual([
      rows[2],
      rows[0],
      rows[1],
    ])
    expect(
      applyEdit(rows, {
        kind: 'reorder',
        order: [taskId('a'), taskId('b'), taskId('c'), taskId('extra')],
        origin: ORIGIN,
      }),
    ).toMatchObject({ kind: 'rejected', why: 'order-does-not-cover-the-queue' })
    expect(
      applyEdit(rows, {
        kind: 'reorder',
        order: [taskId('a'), taskId('b'), taskId('missing')],
        origin: ORIGIN,
      }),
    ).toMatchObject({ kind: 'rejected', why: 'not-queued' })
  })

  it('rejects a same-length order that repeats a task', () => {
    // A repeated ID keeps the length but drops a queued task, so the edit is refused.
    expect(
      applyEdit([pending('a'), pending('b')], {
        kind: 'reorder',
        order: [taskId('a'), taskId('a')],
        origin: ORIGIN,
      }),
    ).toMatchObject({ kind: 'rejected', why: 'order-does-not-cover-the-queue' })
  })
})

describe('matcher equality edge cases', () => {
  const event: ExternalEvent = {
    source: sourceId('events'),
    at: instant(1),
    kind: 'payload',
    payload: { value: [1, { nested: true }] },
  }

  it('compares arrays structurally and rejects a type or length mismatch', () => {
    expect(matches({ kind: 'field', field: 'value', equals: [1, { nested: true }] }, event)).toBe(
      true,
    )
    expect(matches({ kind: 'field', field: 'value', equals: [1] }, event)).toBe(false)
    expect(matches({ kind: 'field', field: 'value', equals: { 0: 1, 1: { nested: true } } }, event)).toBe(
      false,
    )
  })
})
