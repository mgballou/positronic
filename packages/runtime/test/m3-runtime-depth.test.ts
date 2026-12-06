import type { Lane, LaneQueue, QueueRow } from '@positronic/records'
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

import { chatAddress, emptyChatInbox, endChatTurn, enqueueChatMessage } from '../src/chat-inbox.js'
import { deliverReportBack } from '../src/report-back.js'
import { RecordRefused } from '../src/errors.js'
import { integrationLanePool, laneQueueRepository, laneQueueViolations } from '../src/work-pool.js'
import { listScopedRepositories, readMetadata, readScopedText, scopeFromEnv, scopeRoots, scopedPath } from '../src/scope.js'

const row = (id: string, extra: Partial<QueueRow> = {}): QueueRow => ({
  id,
  budget: 1,
  minutes: 15,
  lock: null,
  project: 'alpha',
  lane: 'night',
  brief: `briefs/${id}.md`,
  ...extra,
})

const queue = (rows: QueueRow[]): LaneQueue => ({ rows })

async function withRoot(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'positronic-m3-depth-'))
  try {
    await run(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

describe('chat inbox edge behavior', () => {
  it('starts empty and builds the chat role address', () => {
    expect(emptyChatInbox()).toEqual({ pending: [] })
    expect(chatAddress('instance-a')).toEqual({ role: 'chat', instance: 'instance-a' })
  })

  it('queues while the person turn is open without changing the prior inbox', () => {
    const first = { target: chatAddress('instance-a'), body: 'first' }
    const second = { target: chatAddress('instance-a'), body: 'second' }
    const inbox = { pending: [first] }

    expect(enqueueChatMessage(inbox, second, true)).toEqual({
      inbox: { pending: [first, second] },
      delivered: [],
    })
    expect(inbox.pending).toEqual([first])
  })

  it('delivers queued messages before the new message when the person turn is closed', () => {
    const queued = { target: chatAddress('instance-a'), body: 'queued' }
    const next = { target: chatAddress('instance-a'), body: 'next' }

    expect(enqueueChatMessage({ pending: [queued] }, next, false)).toEqual({
      inbox: { pending: [] },
      delivered: [queued, next],
    })
  })

  it('ends a turn by releasing every pending message and handles an empty inbox', () => {
    const pending = [{ target: chatAddress('instance-a'), body: 'queued' }]
    expect(endChatTurn({ pending })).toEqual({ inbox: { pending: [] }, delivered: pending })
    expect(endChatTurn(emptyChatInbox())).toEqual({ inbox: { pending: [] }, delivered: [] })
  })
})

describe('report-back error propagation', () => {
  it('propagates a pane resolver rejection without delivering', async () => {
    const failure = new Error('pane lookup failed')
    const resolve = vi.fn().mockRejectedValue(failure)
    const deliver = vi.fn()

    await expect(deliverReportBack({ role: 'chat', instance: 'instance-a' }, { resolve }, deliver))
      .rejects.toBe(failure)
    expect(deliver).not.toHaveBeenCalled()
  })

  it('propagates an asynchronous delivery rejection', async () => {
    const failure = new Error('pane is unavailable')
    const resolve = vi.fn().mockResolvedValue('pane-a')
    const deliver = vi.fn().mockRejectedValue(failure)

    await expect(deliverReportBack({ role: 'chat', instance: 'instance-a' }, { resolve }, deliver))
      .rejects.toBe(failure)
    expect(resolve).toHaveBeenCalledWith('chat', 'instance-a')
    expect(deliver).toHaveBeenCalledWith('pane-a')
  })
})

describe('work pool boundaries and queue repository', () => {
  it('keeps a zero budget and an empty spend ledger when creating a pool', () => {
    expect(integrationLanePool('night', 0)).toEqual({ lane: 'night', budgetDollars: 0, records: [] })
  })

  it('accepts exact share and self-work percentage boundaries', () => {
    const rows = [
      row('self-a', { selfWork: true }),
      row('alpha-b'),
      row('beta-a', { project: 'beta' }),
      row('beta-b', { project: 'beta' }),
    ]
    const lanes: Lane[] = [{ name: 'night', on: true, shares: { alpha: 50 }, selfWorkCapPct: 25 }]

    expect(laneQueueViolations(rows, lanes)).toEqual([])
  })

  it('creates a valid queue once and returns false for an existing queue', async () => {
    await withRoot(async (root) => {
      const path = join(root, 'queue.json')
      const queues = laneQueueRepository([{ name: 'night', on: true }])
      const proposed = queue([row('row-a')])

      await expect(queues.create(path, proposed)).resolves.toBe(true)
      await expect(queues.create(path, proposed)).resolves.toBe(false)
      await expect(queues.read(path)).resolves.toEqual(proposed)
    })
  })

  it('reports every refusal in the error shape and leaves a rejected create absent', async () => {
    await withRoot(async (root) => {
      const path = join(root, 'queue.json')
      const queues = laneQueueRepository([{ name: 'night', on: true, only: ['alpha'] }])

      await expect(queues.create(path, queue([row('row-a', { project: 'beta' })])))
        .rejects.toMatchObject({
          name: 'RecordRefused',
          path,
          reason: "row-a: project is outside lane night's only list",
          message: `${path}: record refused before writing: row-a: project is outside lane night's only list`,
        } satisfies Partial<RecordRefused>)
      await expect(queues.read(path)).resolves.toBeNull()
    })
  })
})

describe('scope validation and discovery boundaries', () => {
  it('requires nonempty absolute roots for every scope key', () => {
    for (const value of [undefined, [], '', ['relative/path']]) {
      expect(() => scopeRoots({ repos: value as string | readonly string[], recall: '/recall', vault: '/vault' }, 'repos'))
        .toThrow('scope.repos is required and must declare absolute roots')
    }
  })

  it('allows a root itself and a missing descendant while missing files read as null', async () => {
    await withRoot(async (root) => {
      const scope = { repos: root, recall: root, vault: root }
      const absent = join(root, 'not-created', 'value.txt')

      const canonicalRoot = await realpath(root)
      const canonicalAbsent = join(canonicalRoot, 'not-created', 'value.txt')
      await expect(scopedPath(scope, 'repos', root)).resolves.toBe(canonicalRoot)
      await expect(scopedPath(scope, 'recall', absent)).resolves.toBe(canonicalAbsent)
      await expect(readScopedText(scope, 'vault', absent)).resolves.toBeNull()
    })
  })

  it('propagates a filesystem error other than a missing path', async () => {
    await withRoot(async (root) => {
      const blocker = join(root, 'a-file')
      await writeFile(blocker, 'not a directory')

      await expect(scopedPath({ repos: root, recall: root, vault: root }, 'repos', join(blocker, 'child')))
        .rejects.toMatchObject({ code: 'ENOTDIR' })
    })
  })

  it('reads metadata inside explicit roots and discovers direct and child repositories in order', async () => {
    await withRoot(async (root) => {
      const direct = join(root, 'direct')
      const children = join(root, 'children')
      const childRepo = join(children, 'a-repo')
      const childFolder = join(children, 'empty-folder')
      await Promise.all([mkdir(join(direct, '.git'), { recursive: true }), mkdir(childRepo, { recursive: true }), mkdir(childFolder, { recursive: true })])
      await writeFile(join(direct, 'metadata.md'), 'package metadata')
      await mkdir(join(childRepo, '.git'))
      await writeFile(join(children, 'not-a-repo.txt'), 'ignored')
      const canonicalDirect = await realpath(direct)
      const canonicalChildRepo = await realpath(childRepo)

      await expect(readMetadata([direct], join(direct, 'metadata.md'))).resolves.toBe('package metadata')
      await expect(listScopedRepositories({ repos: [direct, children], recall: root, vault: root }))
        .resolves.toEqual([canonicalChildRepo, canonicalDirect])
    })
  })

  it('validates env scope roots and reports malformed scope JSON', () => {
    expect(scopeFromEnv({ POSITRONIC_SCOPE: JSON.stringify({ repos: '/repos', recall: '/recall', vault: '/vault' }) }))
      .toEqual({ repos: '/repos', recall: '/recall', vault: '/vault' })
    expect(() => scopeFromEnv({ POSITRONIC_SCOPE: JSON.stringify({ repos: 'relative', recall: '/recall', vault: '/vault' }) }))
      .toThrow('scope.repos is required and must declare absolute roots')
    expect(() => scopeFromEnv({ POSITRONIC_SCOPE: '{' })).toThrow(SyntaxError)
  })
})
