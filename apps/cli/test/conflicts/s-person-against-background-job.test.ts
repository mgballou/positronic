/**
 * Conflict row S: the person against a background job. A locked signing
 * agent must not hang or fail an engine commit (proposal 007, row S). The one
 * engine commit on this branch, the instance's first commit, never signs.
 * The ten-second fallback for later commits and its recap line are exercised below.
 */

import { describe, expect, it } from 'vitest'

import { instant, taskId, unsignedCommitLine } from '@positronic/deciding'
import { commitWithSigningFallback } from '../../src/commit.js'
import { firstCommit } from '../../src/trust.js'

describe('S: an engine commit does not wait on the signing agent', () => {
  it('commits the first instance commit with --no-gpg-sign', () => {
    const calls: string[][] = []
    const config = { folder: '/tmp/nova' } as Parameters<typeof firstCommit>[0]

    firstCommit(config, (_program, args) => {
      calls.push(args)
      return args.includes('user.email') ? 'person@example.com' : 'Person'
    })

    const commit = calls.find((args) => args[0] === 'commit')
    expect(commit).toContain('--no-gpg-sign')
  })

  it('retries a later engine commit unsigned after the signing timeout', () => {
    const calls: { args: readonly string[]; timeoutMs: number }[] = []
    const event = commitWithSigningFallback('build-123', ['-m', 'engine commit'], '/tmp/repo', (args, _cwd, timeoutMs) => {
      calls.push({ args, timeoutMs })
      if (calls.length === 1) throw Object.assign(new Error('signing agent timed out'), { code: 'ETIMEDOUT' })
    })

    expect(calls).toEqual([
      { args: ['-m', 'engine commit'], timeoutMs: 10_000 },
      { args: ['--no-gpg-sign', '-m', 'engine commit'], timeoutMs: 10_000 },
    ])
    expect(event).toEqual({ kind: 'commit.unsigned', task: 'build-123', message: 'engine commit' })
  })

  it('includes unsigned commits in the recap line', () => {
    expect(unsignedCommitLine({
      expected: [],
      present: [],
      dropped: [],
      unstarted: [],
      complete: false,
      unsignedCommits: [{ task: taskId('build-123'), message: 'engine commit', at: instant(42) }],
    })).toBe('These commits were made without signatures after the signing agent timed out:\n\n  - build-123 — engine commit')
  })
})
