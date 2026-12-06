import { describe, expect, it } from 'vitest'

import { eventId, instant, shadowReport } from '../src/index.js'

const event = (id: string, primary: boolean, shadow: boolean | null) => ({
  id: eventId(id),
  at: instant(0),
  kind: 'decision.shadowed' as const,
  question: 'blocked-needs-person' as const,
  observation: { task: 'task', pane: 'pane', block: 'choice' as const, text: '', options: 2 },
  primary: { kind: 'noul' as const, value: primary, probability: 1 },
  shadow: shadow === null ? null : { kind: 'noul' as const, value: shadow, probability: 0.8 },
})

describe('shadowReport', () => {
  it('names agreement, disagreement, and the silent-risk false negative', () => {
    expect(
      shadowReport([event('1', true, true), event('2', true, false), event('3', false, null)]),
    ).toEqual({
      consultations: 3,
      agreements: 1,
      disagreements: 1,
      shadowNoWhenPrimaryYes: 1,
    })
  })
})
