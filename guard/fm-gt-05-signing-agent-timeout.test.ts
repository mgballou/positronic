import { describe, expect, it } from 'vitest'
import { commitWithSigningFallback } from '../apps/cli/src/commit.js'
import { EMPTY_RUN_STATE, reduce } from '../packages/deciding/src/event.js'
import { recapFactsFor, unsignedCommitLine } from '../packages/deciding/src/recap.js'
import { costPerPoint, eventId, instant, mins, percent, taskId, zone } from '../packages/deciding/src/primitives.js'

describe('FM-GT-05: a locked signing agent does not hang a commit', () => {
  it('retries unsigned at the injected timeout and returns a recap event', () => {
    const calls: { args: readonly string[]; timeoutMs: number }[] = []
    const event = commitWithSigningFallback(
      'task-1',
      ['-m', 'finish task'],
      '/repo',
      (args, _cwd, timeoutMs) => {
        calls.push({ args, timeoutMs })
        if (calls.length === 1) throw Object.assign(new Error('signing timed out'), { code: 'ETIMEDOUT' })
      },
      10_000,
    )

    expect(calls).toEqual([
      { args: ['-m', 'finish task'], timeoutMs: 10_000 },
      { args: ['--no-gpg-sign', '-m', 'finish task'], timeoutMs: 10_000 },
    ])
    expect(event).toEqual({ kind: 'commit.unsigned', task: 'task-1', message: 'finish task' })
    expect(event?.kind).toBe('commit.unsigned')
  })

  it('does not retry a commit error unrelated to the signing timeout', () => {
    let attempts = 0

    expect(() =>
      commitWithSigningFallback('task-1', ['-m', 'finish task'], '/repo', () => {
        attempts += 1
        throw Object.assign(new Error('hook failed'), { code: 1 })
      }),
    ).toThrow('hook failed')
    expect(attempts).toBe(1)
  })

  it('keeps the unsigned event in the run state and exposes it to the recap', () => {
    const seed = {
      zone: zone('America/New_York'),
      rate: costPerPoint(0.39),
      ceiling: percent(85),
      deadline: instant(100_000),
      concurrency: 1,
      idleSpan: mins(20),
      refill: false,
      recapWait: mins(10),
    }
    const event = {
      id: eventId('event-1'),
      at: instant(1_000),
      kind: 'commit.unsigned' as const,
      task: taskId('task-1'),
      message: 'finish task',
    }
    const facts = recapFactsFor(reduce(EMPTY_RUN_STATE(seed), event))

    expect(unsignedCommitLine(facts)).toContain('task-1 — finish task')
  })
})
