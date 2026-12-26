import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { checkResultOf, fileMergeCycleStore, ghHostedReader, reviewStateOf, runMergeCycle } from '../src/merge-cycle.js'
import type { HostedReader, MergeCycleStore } from '../src/merge-cycle.js'
import { EMPTY_RUN_STATE } from '../../../packages/deciding/src/index.js'

const folders: string[] = []
afterEach(async () => {
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true })
})

const head = 'a'.repeat(40)
const older = 'b'.repeat(40)
const owner = { author: { login: 'owner' }, authorAssociation: 'OWNER' }

const finished = (id: string, cwd: string) => ({
  queue: [{ id, cwd, brief: 'b', preconditions: [] }],
  sentinels: [{ task: id }], started: [id], stopped: null,
})
const hostedFor = (calls: string[]): HostedReader => ({
  repoFor: async () => ({ repo: 'o/r', defaultBranch: 'main' }),
  baselineCheck: async () => ({ baseBranch: 'main', result: 'passed' }),
  pullRequest: async (_repo, branch) => {
    calls.push(branch)
    return { number: 1, state: 'OPEN', headSha: head, baseBranch: 'main', check: 'passed', review: 'fresh' }
  },
  behindBy: async () => 0,
})

const store = (): MergeCycleStore & { stops: string[] } => {
  const stops: string[] = []
  const baseline: Record<string, { phase: 'baseline'; result: 'pending' | 'passed' | 'failed' }> = {}
  return { stops, branches: async () => ({}), recordBranch: async () => undefined, baselines: async () => baseline, recordBaseline: async (row, result) => { baseline[row] = { phase: 'baseline', result } }, stopped: async () => stops, recordStops: async (rows) => { stops.push(...rows) }, journal: async () => undefined }
}

describe('review freshness', () => {
  it('is fresh only when a trusted approval or review comment names the current head', () => {
    expect(reviewStateOf([{ ...owner, state: 'APPROVED', commit: { oid: head } }], [], head)).toBe('fresh')
    expect(reviewStateOf([], [{ authorAssociation: 'OWNER', body: `Positronic review: clean ${head}` }], head)).toBe('fresh')
  })

  it('is stale after a push and absent when nobody trusted reviewed', () => {
    expect(reviewStateOf([{ ...owner, state: 'APPROVED', commit: { oid: older } }], [], head)).toBe('stale')
    expect(reviewStateOf([], [{ authorAssociation: 'OWNER', body: `Positronic review: clean ${older}` }], head)).toBe('stale')
    expect(reviewStateOf([], [], head)).toBe('absent')
  })

  it('ignores an approval or comment from an account with no standing', () => {
    expect(reviewStateOf([{ author: { login: 'x' }, authorAssociation: 'NONE', state: 'APPROVED', commit: { oid: head } }], [], head)).toBe('absent')
    expect(reviewStateOf([], [{ authorAssociation: 'CONTRIBUTOR', body: `Positronic review: clean ${head}` }], head)).toBe('absent')
  })

  it('refuses approvals or review comments from non-owner accounts even with member or collaborator standing', () => {
    for (const nonOwner of ['MEMBER', 'COLLABORATOR', 'CONTRIBUTOR', 'NONE', undefined]) {
      expect(reviewStateOf([], [{ authorAssociation: nonOwner, body: `Positronic review: clean ${head}` }], head)).toBe('absent')
      expect(reviewStateOf([{ author: { login: 'user' }, authorAssociation: nonOwner, state: 'APPROVED', commit: { oid: head } }], [], head)).toBe('absent')
    }
  })

  it('accepts review comments case-insensitively and ignores malformed syntax', () => {
    expect(reviewStateOf([], [{ authorAssociation: 'OWNER', body: `Positronic review: clean ${head.toUpperCase()}` }], head)).toBe('fresh')
    expect(reviewStateOf([], [{ authorAssociation: 'OWNER', body: `Positronic review: clean ${head.slice(0, 39)}` }], head)).toBe('absent')
  })

  it('treats a later change request or dismissal by the same reviewer as the last word', () => {
    const approved = { ...owner, state: 'APPROVED', commit: { oid: head } }
    expect(reviewStateOf([approved, { ...owner, state: 'CHANGES_REQUESTED', commit: { oid: head } }], [], head)).toBe('absent')
    expect(reviewStateOf([approved, { ...owner, state: 'DISMISSED', commit: { oid: head } }], [], head)).toBe('absent')
  })
})

describe('check results', () => {
  it('passes only when at least one check was reported and every one is done and green', () => {
    expect(checkResultOf([])).toBe('pending')
    expect(checkResultOf([{ status: 'COMPLETED', conclusion: 'SUCCESS' }, { state: 'SUCCESS' }])).toBe('passed')
    expect(checkResultOf([{ status: 'COMPLETED', conclusion: 'SUCCESS' }, { status: 'IN_PROGRESS' }])).toBe('pending')
    expect(checkResultOf([{ status: 'IN_PROGRESS' }, { status: 'COMPLETED', conclusion: 'FAILURE' }])).toBe('failed')
    expect(checkResultOf([{ state: 'ERROR' }])).toBe('failed')
  })

  it('does not call a set of skipped checks green', () => {
    expect(checkResultOf([{ status: 'COMPLETED', conclusion: 'SKIPPED' }])).toBe('pending')
    expect(checkResultOf([{ status: 'COMPLETED', conclusion: 'SKIPPED' }, { status: 'COMPLETED', conclusion: 'SUCCESS' }])).toBe('passed')
  })
})

describe('hosted reader over gh', () => {
  it('reads the pull request and base distance from gh output', async () => {
    const calls: string[][] = []
    const reader = ghHostedReader(async (args) => {
      calls.push([...args])
      if (args[0] === 'repo') return JSON.stringify({ nameWithOwner: 'o/r', defaultBranchRef: { name: 'main' } })
      if (args[0] === 'pr') {
        return JSON.stringify({
          number: 7, state: 'OPEN', headRefOid: head, baseRefName: 'main',
          statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }],
          reviews: [{ ...owner, state: 'APPROVED', commit: { oid: head } }], comments: [],
        })
      }
      if (args[0] === 'api' && args[1] === 'repos/o/r/commits/main/check-runs') {
        return JSON.stringify({ check_runs: [{ status: 'COMPLETED', conclusion: 'SUCCESS', head_sha: older }] })
      }
      if (args[0] === 'api' && args[1] === `repos/o/r/commits/${older}/check-runs`) {
        return JSON.stringify({ check_runs: [{ status: 'COMPLETED', conclusion: 'FAILURE', head_sha: older }] })
      }
      return JSON.stringify({ behind_by: 3 })
    })

    expect(await reader.pullRequest('o/r', 'feature')).toEqual({
      number: 7, state: 'OPEN', headSha: head, baseBranch: 'main', check: 'passed', review: 'fresh',
    })
    expect(await reader.behindBy('o/r', 'main', head)).toBe(3)
    expect(await reader.baselineCheck!('/repo')).toEqual({ baseBranch: 'main', result: 'passed', sha: older })
    expect(await reader.checkOf!('o/r', older)).toBe('failed')
    expect(calls[1]).toEqual(['api', `repos/o/r/compare/main...${head}`])
  })

  it('evaluates review comments from the pull request view output', async () => {
    const ownerCommentReader = ghHostedReader(async () => JSON.stringify({
      number: 8, state: 'OPEN', headRefOid: head, baseRefName: 'main',
      statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }],
      reviews: [],
      comments: [{ authorAssociation: 'OWNER', body: `Positronic review: clean ${head}` }],
    }))
    expect(await ownerCommentReader.pullRequest('o/r', 'feature')).toMatchObject({ review: 'fresh' })

    const nonOwnerCommentReader = ghHostedReader(async () => JSON.stringify({
      number: 8, state: 'OPEN', headRefOid: head, baseRefName: 'main',
      statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }],
      reviews: [],
      comments: [{ authorAssociation: 'MEMBER', body: `Positronic review: clean ${head}` }],
    }))
    expect(await nonOwnerCommentReader.pullRequest('o/r', 'feature')).toMatchObject({ review: 'absent' })
  })

  it('holds a draft pull request even when its checks are green', async () => {
    const reader = ghHostedReader(async () => JSON.stringify({
      number: 7, state: 'OPEN', isDraft: true, headRefOid: head, baseRefName: 'main',
      statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }], reviews: [], comments: [],
    }))

    expect(await reader.pullRequest('o/r', 'feature')).toMatchObject({ check: 'pending' })
  })

  it('reports a branch with no pull request as none and any other failure as a failure', async () => {
    const none = ghHostedReader(async () => { throw new Error('no pull requests found for branch "x"') })
    expect(await none.pullRequest('o/r', 'x')).toBeNull()
    const down = ghHostedReader(async () => { throw new Error('HTTP 502') })
    await expect(down.pullRequest('o/r', 'x')).rejects.toThrow('HTTP 502')
  })
})

describe('merge cycle', () => {
  it('raises the baseline repair signal for a failed base check and merges after a passing base check', async () => {
    const failedStore = store()
    await failedStore.recordBaseline!('a', 'failed')
    const failed = await runMergeCycle({
      state: finished('a', '/repo') as never, merge: { 'o/r': 'on-green' }, hosted: hostedFor([]),
      branchOf: async () => 'row/a', store: failedStore, run: vi.fn(), now: () => 0,
    })
    expect(failed).toMatchObject({ repairSignals: [{ failedRowId: 'a', baseBranch: 'main' }], merged: [] })
    expect(failedStore.stops).toContain('a')

    const passedStore = store()
    await passedStore.recordBaseline!('a', 'passed')
    const passed = await runMergeCycle({
      state: finished('a', '/repo') as never, merge: { 'o/r': 'on-green' }, hosted: hostedFor([]),
      branchOf: async () => 'row/a', store: passedStore, run: vi.fn(), now: () => 0,
    })
    expect(passed).toMatchObject({ repairSignals: [], merged: ['a'] })
  })

  describe('a base commit whose checks failed before the row began', () => {
    const base = 'c'.repeat(40)
    /** One cycle over a row whose recorded baseline failed on `base`, with the checks of `base` read again. */
    const cycle = async (reread: () => Promise<'pending' | 'passed' | 'failed'>, sha: string | undefined = base) => {
      const folder = await mkdtemp(join(tmpdir(), 'positronic-baseline-'))
      folders.push(folder)
      const files = fileMergeCycleStore(folder, 'instance', 'run')
      await files.recordBaseline!('a', 'failed', sha)
      const asked: string[] = []
      const report = await runMergeCycle({
        state: finished('a', '/repo') as never, merge: { 'o/r': 'on-green' }, store: files,
        hosted: { ...hostedFor([]), checkOf: async (repo, commit) => { asked.push(`${repo}@${commit}`); return reread() } },
        branchOf: async () => 'row/a', run: vi.fn(), now: () => 0,
      })
      return { report, asked, stopped: await files.stopped(), recorded: (await files.baselines!())['a']?.result }
    }

    it('asks for no repair once the same commit passes, and merges the row', async () => {
      expect(await cycle(async () => 'passed')).toEqual({
        report: { repos: ['o/r'], merged: ['a'], repairSignals: [] }, asked: [`o/r@${base}`], stopped: [], recorded: 'passed',
      })
    })

    it('asks for a repair while the same commit still fails', async () => {
      expect(await cycle(async () => 'failed')).toEqual({
        report: { repos: ['o/r'], merged: [], repairSignals: [{ failedRowId: 'a', baseBranch: 'main' }] },
        asked: [`o/r@${base}`], stopped: ['a'], recorded: 'failed',
      })
    })

    it.each([
      ['its checks are running again', async () => 'pending' as const],
      ['GitHub cannot be read', async () => { throw new Error('HTTP 502') }],
    ])('holds the row without a repair while %s', async (_, reread) => {
      expect(await cycle(reread)).toEqual({
        report: { repos: ['o/r'], merged: [], repairSignals: [] }, asked: [`o/r@${base}`], stopped: [], recorded: 'failed',
      })
    })
  })

  it('reads a row\'s branch once and keeps it when the directory is checked out elsewhere', async () => {
    const seenBranches: string[] = []
    const kept: Record<string, string> = {}
    const base = {
      state: finished('a', '/repo') as never, merge: { 'o/r': 'on-green' } as const, hosted: hostedFor(seenBranches),
      store: { ...store(), branches: async () => ({ ...kept }), recordBranch: async (row: string, branch: string) => { kept[row] = branch } },
      run: vi.fn(), now: () => 0,
    }

    await runMergeCycle({ ...base, branchOf: async () => 'row/a' })
    await runMergeCycle({ ...base, branchOf: async () => 'row/b-now' })

    expect(seenBranches).toEqual(['row/a', 'row/a'])
  })

  it('refuses to guess the branch of rows that share a directory', async () => {
    const seenBranches: string[] = []
    const state = { queue: [
      { id: 'a', cwd: '/repo', brief: 'b', preconditions: [] }, { id: 'b', cwd: '/repo', brief: 'b', preconditions: [] },
    ], sentinels: [{ task: 'a' }, { task: 'b' }], started: ['a', 'b'], stopped: null }
    const run = vi.fn()

    await runMergeCycle({
      state: state as never, merge: { 'o/r': 'on-green' }, hosted: hostedFor(seenBranches),
      branchOf: async () => 'row/whatever', store: store(), run, now: () => 0,
    })

    expect(seenBranches).toEqual([])
    expect(run).not.toHaveBeenCalled()
  })

})

describe('merge cycle gates', () => {
  it('skips a numeric branch name, which gh would read as a pull request number', async () => {
    for (const branch of ['42', '#7', '+7', '#+7', '#-7']) {
      const seenBranches: string[] = []
      const run = vi.fn()

      await runMergeCycle({
        state: finished('a', '/repo') as never, merge: { 'o/r': 'on-green' }, hosted: hostedFor(seenBranches),
        branchOf: async () => branch, store: store(), run, now: () => 0,
      })

      expect(seenBranches).toEqual([])
      expect(run).not.toHaveBeenCalled()
    }
  })

  it('does not merge a pull request that targets a branch other than the default', async () => {
    const hosted: HostedReader = {
      ...hostedFor([]),
      pullRequest: async () => ({ number: 1, state: 'OPEN', headSha: head, baseBranch: 'release', check: 'passed', review: 'fresh' }),
    }
    const run = vi.fn()

    await runMergeCycle({
      state: finished('a', '/repo') as never, merge: { 'o/r': 'on-green' }, hosted,
      branchOf: async () => 'row/a', store: store(), run, now: () => 0,
    })

    expect(run).not.toHaveBeenCalled()
  })

  it('treats /repo and /repo/ as one directory', async () => {
    const state = { queue: [
      { id: 'a', cwd: '/repo', brief: 'b', preconditions: [] }, { id: 'b', cwd: '/repo/', brief: 'b', preconditions: [] },
    ], sentinels: [{ task: 'a' }, { task: 'b' }], started: ['a', 'b'], stopped: null }
    const seenBranches: string[] = []

    await runMergeCycle({
      state: state as never, merge: { 'o/r': 'on-green' }, hosted: hostedFor(seenBranches),
      branchOf: async () => 'row/x', store: store(), run: vi.fn(), now: () => 0,
    })

    expect(seenBranches).toEqual([])
  })

  it('runs no merge once the run has stopped, even mid-cycle', async () => {
    let halted = false
    const hosted: HostedReader = { ...hostedFor([]), behindBy: async () => { halted = true; return 0 } }
    const run = vi.fn()

    const result = await runMergeCycle({
      state: finished('a', '/repo') as never, merge: { 'o/r': 'on-green' }, hosted,
      branchOf: async () => 'row/a', store: store(), run, now: () => 0, halted: () => halted,
    })

    expect(run).not.toHaveBeenCalled()
    expect(result).toMatchObject({ merged: [] })
  })

})

describe('merge cycle halting', () => {
  it('stops reading base distances once halted, and merges none of the rows already read', async () => {
    const state = { queue: [
      { id: 'a', cwd: '/a', brief: 'b', preconditions: [] }, { id: 'b', cwd: '/b', brief: 'b', preconditions: [] },
    ], sentinels: [{ task: 'a' }, { task: 'b' }], started: ['a', 'b'], stopped: null }
    let halted = false
    const behindBy = vi.fn(async () => { halted = true; return 0 })
    const run = vi.fn()

    const result = await runMergeCycle({
      state: state as never, merge: { 'o/r': 'on-green' }, hosted: { ...hostedFor([]), behindBy },
      branchOf: async (cwd) => `row/${cwd.slice(1)}`, store: store(), run, now: () => 0, halted: () => halted,
    })

    expect(behindBy).toHaveBeenCalledTimes(1)
    expect(run).not.toHaveBeenCalled()
    expect(result).toMatchObject({ merged: [] })
  })

  it('journals the rows it could not read even when a halt ends the cycle', async () => {
    const state = { queue: [
      { id: 'a', cwd: '/a', brief: 'b', preconditions: [] }, { id: 'b', cwd: '/b', brief: 'b', preconditions: [] },
    ], sentinels: [{ task: 'a' }, { task: 'b' }], started: ['a', 'b'], stopped: null }
    let halted = false
    const entries: Array<Record<string, unknown>> = []
    const hosted: HostedReader = { ...hostedFor([]), repoFor: async (cwd) => {
      if (cwd === '/a') throw new Error('gh is down')
      halted = true
      return { repo: 'o/r', defaultBranch: 'main' }
    } }

    await runMergeCycle({
      state: state as never, merge: { 'o/r': 'on-green' }, hosted, branchOf: async () => 'row/x',
      store: { ...store(), journal: async (entry) => { entries.push(entry) } }, run: vi.fn(), now: () => 0, halted: () => halted,
    })

    expect(entries).toEqual([{ at: 0, unread: [{ row: 'a', why: 'gh is down' }] }])
  })

})

describe('merge cycle halting reads', () => {
  it('leaves stops and the repository journal alone, but keeps unread reasons, when a halt lands in the base reads', async () => {
    const state = { queue: ['a', 'b', 'c'].map((id) => ({ id, cwd: `/${id}`, brief: 'b', preconditions: [] })),
      sentinels: [{ task: 'a' }, { task: 'b' }, { task: 'c' }], started: ['a', 'b', 'c'], stopped: null }
    let halted = false
    const entries: Array<Record<string, unknown>> = []
    const recordStops = vi.fn(async () => undefined)
    const hosted: HostedReader = {
      ...hostedFor([]),
      repoFor: async (cwd) => {
        if (cwd === '/a') throw new Error('gh is down')
        return { repo: 'o/r', defaultBranch: 'main' }
      },
      behindBy: async () => { halted = true; return 0 },
    }
    const run = vi.fn()

    await runMergeCycle({
      state: state as never, merge: { 'o/r': 'on-green' }, hosted, branchOf: async (cwd) => `row${cwd}`,
      store: { ...store(), recordStops, journal: async (entry) => { entries.push(entry) } }, run, now: () => 0, halted: () => halted,
    })

    expect(run).not.toHaveBeenCalled()
    expect(recordStops).not.toHaveBeenCalled()
    expect(entries).toEqual([{ at: 0, unread: [{ row: 'a', why: 'gh is down' }] }])
  })

  it('reads no branch and no pull request for a row once a halt lands in its repository read', async () => {
    const state = { queue: ['a', 'b'].map((id) => ({ id, cwd: `/${id}`, brief: 'b', preconditions: [] })),
      sentinels: [{ task: 'a' }, { task: 'b' }], started: ['a', 'b'], stopped: null }
    let halted = false
    const pulls: string[] = []
    const branchReads: string[] = []
    const hosted: HostedReader = {
      ...hostedFor(pulls),
      repoFor: async (cwd) => {
        if (cwd === '/b') halted = true
        return { repo: 'o/r', defaultBranch: 'main' }
      },
    }

    await runMergeCycle({
      state: state as never, merge: { 'o/r': 'on-green' }, hosted,
      branchOf: async (cwd) => { branchReads.push(cwd); return `row${cwd}` }, store: store(), run: vi.fn(), now: () => 0, halted: () => halted,
    })

    expect(branchReads).toEqual(['/a'])
    expect(pulls).toEqual(['row/a'])
  })

  it('reads no pull request for a row once a halt lands in its branch read', async () => {
    const state = { queue: ['a', 'b'].map((id) => ({ id, cwd: `/${id}`, brief: 'b', preconditions: [] })),
      sentinels: [{ task: 'a' }, { task: 'b' }], started: ['a', 'b'], stopped: null }
    let halted = false
    const pulls: string[] = []

    await runMergeCycle({
      state: state as never, merge: { 'o/r': 'on-green' }, hosted: hostedFor(pulls),
      branchOf: async (cwd) => { if (cwd === '/b') halted = true; return `row${cwd}` },
      store: store(), run: vi.fn(), now: () => 0, halted: () => halted,
    })

    expect(pulls).toEqual(['row/a'])
  })
})

describe('merge cycle serial merging', () => {
  it('merges at most one row per repository in a cycle', async () => {
    const state = { queue: [
      { id: 'a', cwd: '/a', brief: 'b', preconditions: [] }, { id: 'b', cwd: '/b', brief: 'b', preconditions: [] },
    ], sentinels: [{ task: 'a' }, { task: 'b' }], started: ['a', 'b'], stopped: null }
    const run = vi.fn()

    const report = await runMergeCycle({
      state: state as never, merge: { 'o/r': 'on-green' }, hosted: hostedFor([]),
      branchOf: async (cwd) => `row/${cwd.slice(1)}`, store: store(), run, now: () => 0,
    })

    expect(run).toHaveBeenCalledTimes(1)
    expect(report).toMatchObject({ merged: ['a'] })
  })


  it('makes no GitHub call and runs nothing without a merge block', async () => {
    const hosted: HostedReader = { repoFor: vi.fn(), pullRequest: vi.fn(), behindBy: vi.fn() }
    const run = vi.fn()

    const report = await runMergeCycle({
      state: EMPTY_RUN_STATE({} as never), merge: undefined, hosted, branchOf: async () => 'b', store: store(), run, now: () => 0,
    })

    expect(report).toEqual({ skipped: 'no-merge-config' })
    expect(hosted.repoFor).not.toHaveBeenCalled()
    expect(run).not.toHaveBeenCalled()
  })
})
