import { describe, expect, it } from 'vitest'

import { FABLE_TURN_MAX_OUTPUT_CHARACTERS, runFableTurn } from '../src/index.js'
import type { FableTurnExecutor, FableTurnReservation } from '../src/index.js'

const trigger = {
  enabled: true,
  triggerId: 'plan-ready-17',
  bodyOfWorkId: 'plan-17',
  prompt: 'Review the coherent plan and report concrete risks.',
  startedAt: '2026-11-05T14:00:00.000Z',
}

function fakeExecutor(output: string, calls: unknown[] = []): FableTurnExecutor {
  return async (prompt, limits) => {
    calls.push({ prompt, limits })
    return {
      output,
      turns: 1,
      filesChanged: 0,
      completedAt: '2026-11-05T14:00:03.000Z',
    }
  }
}

const reservation = (): FableTurnReservation => async () => true

describe('runFableTurn', () => {
  it('runs one read-only bounded harness turn and returns its record', async () => {
    const calls: unknown[] = []

    const result = await runFableTurn(trigger, reservation(), fakeExecutor('Two concrete risks.', calls))

    expect(calls).toEqual([{
      prompt: trigger.prompt,
      limits: { maxTurns: 1, maxOutputCharacters: FABLE_TURN_MAX_OUTPUT_CHARACTERS, readOnly: true },
    }])
    expect(result).toEqual({
      kind: 'recorded',
      record: {
        kind: 'fable.turn',
        bodyOfWorkId: 'plan-17',
        triggerId: 'plan-ready-17',
        startedAt: '2026-11-05T14:00:00.000Z',
        completedAt: '2026-11-05T14:00:03.000Z',
        prompt: trigger.prompt,
        output: 'Two concrete risks.',
        turns: 1,
        filesChanged: 0,
        status: 'recorded',
        reason: null,
      },
    })
  })

  it('does not call the harness for a disabled trigger', async () => {
    let called = false
    const executor: FableTurnExecutor = async () => {
      called = true
      throw new Error('disabled triggers must not invoke the harness')
    }

    const result = await runFableTurn({ ...trigger, enabled: false }, reservation(), executor)

    expect(called).toBe(false)
    expect(result).toEqual({ kind: 'skipped', reason: 'disabled' })
  })

  it('does not run a body of work whose atomic turn reservation already exists', async () => {
    let called = false
    const executor: FableTurnExecutor = async () => {
      called = true
      throw new Error('a body of work can have only one Fable turn')
    }

    const result = await runFableTurn(trigger, async () => false, executor)

    expect(called).toBe(false)
    expect(result).toEqual({ kind: 'skipped', reason: 'already-reviewed' })
  })

  it('allows only one concurrent trigger to claim a body of work', async () => {
    const claimed = new Set<string>()
    const calls: unknown[] = []
    const reserve: FableTurnReservation = async (bodyOfWorkId) => {
      if (claimed.has(bodyOfWorkId)) return false
      claimed.add(bodyOfWorkId)
      return true
    }
    const execute = fakeExecutor('One review.', calls)

    const results = await Promise.all([
      runFableTurn(trigger, reserve, execute),
      runFableTurn({ ...trigger, triggerId: 'plan-ready-18' }, reserve, execute),
    ])

    expect(calls).toHaveLength(1)
    expect(results.map((result) => result.kind).sort()).toEqual(['recorded', 'skipped'])
  })

  it('refuses an oversized prompt without invoking the harness', async () => {
    let called = false
    const executor: FableTurnExecutor = async () => {
      called = true
      throw new Error('oversized prompts must be refused before execution')
    }

    const result = await runFableTurn({ ...trigger, prompt: 'x'.repeat(16_001) }, reservation(), executor)

    expect(called).toBe(false)
    expect(result).toEqual({ kind: 'refused', reason: 'prompt-too-large' })
  })
})

describe('runFableTurn record boundaries', () => {
  it('records refusal when the harness exceeds the one-turn or no-edit boundary', async () => {
    const result = await runFableTurn(trigger, reservation(), async () => ({
      output: 'Review complete.',
      turns: 2,
      filesChanged: 1,
      completedAt: '2026-11-05T14:00:03.000Z',
    }))

    expect(result).toEqual({
      kind: 'refused',
      reason: 'harness-boundary-violated',
      record: {
        kind: 'fable.turn',
        bodyOfWorkId: 'plan-17',
        triggerId: 'plan-ready-17',
        startedAt: '2026-11-05T14:00:00.000Z',
        completedAt: '2026-11-05T14:00:03.000Z',
        prompt: trigger.prompt,
        output: 'Review complete.',
        turns: 2,
        filesChanged: 1,
        status: 'refused',
        reason: 'harness-boundary-violated',
      },
    })
  })

  it('refuses an output larger than the recording limit', async () => {
    const result = await runFableTurn(
      trigger,
      reservation(),
      fakeExecutor('x'.repeat(FABLE_TURN_MAX_OUTPUT_CHARACTERS + 1)),
    )

    expect(result).toEqual({
      kind: 'refused',
      reason: 'output-too-large',
      record: {
        kind: 'fable.turn',
        bodyOfWorkId: 'plan-17',
        triggerId: 'plan-ready-17',
        startedAt: '2026-11-05T14:00:00.000Z',
        completedAt: '2026-11-05T14:00:03.000Z',
        prompt: trigger.prompt,
        output: null,
        turns: 1,
        filesChanged: 0,
        status: 'refused',
        reason: 'output-too-large',
      },
    })
  })
})
