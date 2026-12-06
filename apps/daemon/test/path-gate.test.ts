import { describe, expect, it } from 'vitest'

import { gatePathConflicts, ghPullRequests, pathBlockers } from '../src/path-gate.js'
import { EMPTY_RUN_STATE } from '../../../packages/deciding/src/event.js'
import { absPath, costPerPoint, dollars, instant, mins, paneId, percent, taskId, zone } from '../../../packages/deciding/src/primitives.js'
import type { RunSeed, RunState } from '../../../packages/deciding/src/event.js'
import type { Task } from '../../../packages/deciding/src/queue.js'
import type { EventDraft } from '../../../packages/deciding/src/event.js'
import type { EventLog } from '../../../packages/store/src/event-log.js'

const SEED: RunSeed = {
  zone: zone('America/New_York'),
  rate: costPerPoint(0.39),
  ceiling: percent(85),
  deadline: instant(1_787_486_400_000),
  concurrency: 3,
  idleSpan: mins(20),
  refill: false,
  recapWait: mins(10),
}

const waitingTask = (paths: readonly string[]): Task => ({
  id: taskId('path-row'),
  budget: dollars(10),
  minutes: mins(30),
  lock: null,
  cwd: absPath('/work/repo'),
  paths,
  brief: 'queue/briefs/path-row.md',
})

const eventLog = (): EventLog & { readonly drafts: EventDraft[] } => {
  const drafts: EventDraft[] = []
  return {
    drafts,
    async events() { return [] },
    async append(draft) {
      drafts.push(draft)
      return { ...draft, id: `event-${drafts.length}` as never }
    },
    async replay(state) { return state },
  }
}

describe('path gate', () => {
  it('holds paths containing a newline with a clear reason', async () => {
    const task = waitingTask(['src/a.ts\nnotes'])
    const state = { ...EMPTY_RUN_STATE(SEED), queue: [task] }
    const blockers = await pathBlockers({ state, list: async () => [], folder: '/instance' })

    expect(blockers.get(String(task.id))?.why).toContain('paths-newline: paths must be single-line repo-relative paths')
  })

  it('rejects brace globs and names the supported path form', async () => {
    const task = waitingTask(['src/{a,b}.ts'])
    const state = { ...EMPTY_RUN_STATE(SEED), queue: [task] }
    const blockers = await pathBlockers({ state, list: async () => [], folder: '/instance' })

    expect(blockers.get(String(task.id))?.why).toContain('brace globs are unsupported; use literal repo-relative paths')
  })

  it('keeps gh request IDs out of the hold reason and appends only one hold event', async () => {
    const task = waitingTask(['src/a.ts'])
    const log = eventLog()
    const state: RunState = { ...EMPTY_RUN_STATE(SEED), queue: [task] }
    let request = 0
    const list = ghPullRequests(async () => {
      request += 1
      throw Object.assign(new Error('gh failed'), { stderr: `HTTP 502: Bad Gateway (request-id: abc-${request})` })
    })
    const repoOf = async (cwd: string) => cwd

    expect(await gatePathConflicts({ state, log, list, folder: '/instance', repoOf, now: instant(1) })).toBe(true)
    const first = log.drafts[0]
    expect(first).toMatchObject({ kind: 'task.held', task: task.id, why: 'paths-unreadable: could not list open pull requests (gh pr list failed (http-502))' })
    const heldState: RunState = { ...state, heldRows: [{ task: task.id, cwd: '/work/repo', file: 'pull request list', why: (first as Extract<EventDraft, { kind: 'task.held' }>).why }] }

    expect(await gatePathConflicts({ state: heldState, log, list, folder: '/instance', repoOf, now: instant(2) })).toBe(false)
    expect(log.drafts).toHaveLength(1)
  })

})

describe('path gate gh failure classes', () => {
  it('names a different, stable error class for each kind of gh failure', async () => {
    const reasonFor = async (stderr: string) => {
      const list = ghPullRequests(async () => { throw Object.assign(new Error('gh failed'), { stderr }) })
      return list('/work/repo').then(() => 'no error', (error: unknown) => (error as Error).message)
    }

    expect(await reasonFor('HTTP 502: Bad Gateway (request-id: a1)')).toBe('gh pr list failed (http-502)')
    expect(await reasonFor('HTTP 502: Bad Gateway (request-id: b2)')).toBe('gh pr list failed (http-502)')
    expect(await reasonFor('You are not logged in to any GitHub hosts. Run gh auth login')).toBe('gh pr list failed (auth)')
    expect(await reasonFor('HTTP 401: Bad credentials (request-id: c3)')).toBe('gh pr list failed (auth)')
    expect(await reasonFor('API rate limit exceeded for user (request-id: d4)')).toBe('gh pr list failed (rate-limit)')
    // GitHub sends most REST rate limits, and all secondary ones, as HTTP 403: the operator must wait, not log in again.
    expect(await reasonFor('HTTP 403: API rate limit exceeded for user ID 1. (request-id: e5)')).toBe('gh pr list failed (rate-limit)')
    expect(await reasonFor('HTTP 403: You have exceeded a secondary rate limit. (request-id: f6)')).toBe('gh pr list failed (rate-limit)')
    expect(await reasonFor('GraphQL: API rate limit exceeded for user ID 1.')).toBe('gh pr list failed (rate-limit)')
    expect(await reasonFor('HTTP 403: Resource not accessible by integration (request-id: g7)')).toBe('gh pr list failed (auth)')
    expect(await reasonFor('dial tcp: lookup api.github.com: no such host')).toBe('gh pr list failed (unknown-host)')
    expect(await reasonFor('something odd 8f3a')).toBe('gh pr list failed (other)')
  })

  it('scans a running row once', async () => {
    const runTask: Task = {
      id: taskId('run-1'),
      budget: dollars(10),
      minutes: mins(30),
      lock: null,
      cwd: absPath('/work/repo-a'),
      paths: ['src/common.ts'],
      brief: 'queue/briefs/run-1.md',
    }
    const waitTask: Task = {
      id: taskId('wait-2'),
      budget: dollars(10),
      minutes: mins(30),
      lock: null,
      cwd: absPath('/work/repo-b'),
      paths: ['src/common.ts'],
      brief: 'queue/briefs/wait-2.md',
    }

    const state: RunState = {
      ...EMPTY_RUN_STATE(SEED),
      phase: 'dispatching',
      queue: [runTask, waitTask],
      running: [{ task: runTask, pane: paneId('p1'), since: instant(0) }],
      started: [runTask.id],
    }

    const scanned: string[] = []
    const repoOf = async (cwd: string) => {
      scanned.push(cwd)
      return cwd
    }

    await pathBlockers({
      state,
      list: async () => [],
      folder: '/instance',
      repoOf,
    })

    // /work/repo-a belongs to the running row. When checking candidates for waitTask,
    // /work/repo-a must be scanned once, not twice.
    const repoAScans = scanned.filter((dir) => dir === '/work/repo-a')
    expect(repoAScans).toHaveLength(1)
  })
})
