import { describe, expect, it } from 'vitest'

import { superviseAfterBriefCheck, superviseAutonomy } from '../src/autonomy.js'
import { briefCheckBeforeStart } from '../src/brief-check.js'

describe('the brief check before a task starts', () => {
  it('refuses a brief that fails the injected check before supervision can begin', () => {
    const result = superviseAfterBriefCheck({
      brief: 'brief text',
      checkBrief: () => ({ kind: 'refuse', reason: 'brief contains a budget line' }),
      supervision: { context: { row: 'normal' }, observations: [] },
    })

    expect(result).toEqual({ kind: 'refused', reason: 'brief contains a budget line' })
  })

  it('passes the supervision result through unchanged for an accepted brief', () => {
    const supervision = { context: { row: 'normal' as const }, observations: [] }

    expect(superviseAfterBriefCheck({ brief: 'brief text', checkBrief: () => ({ kind: 'pass' }), supervision }))
      .toEqual({ kind: 'start', supervision: superviseAutonomy(supervision) })
  })

  it('records a checker exception as a refusal', () => {
    expect(briefCheckBeforeStart('brief text', () => { throw new Error('checker unavailable') }))
      .toEqual({ kind: 'refused', reason: 'checker unavailable' })
  })
})
