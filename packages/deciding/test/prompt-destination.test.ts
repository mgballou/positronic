import { describe, expect, it } from 'vitest'
import { deliverToFor, PROMPT_KINDS } from '../src/index.js'

describe('daemon prompt delivery', () => {
  it.each(PROMPT_KINDS)('keeps %s away from chat', (kind) => {
    expect(['helper', 'waits-for-the-pane']).toContain(deliverToFor(kind, undefined))
  })

  it.each(['continue-after-limit', 'task-brief', 'sentinel-refused', 'status-check', 'approach-change', 'wrap-up'] as const)(
    'keeps task-directed %s in its task pane after repeated refusals',
    (kind) => {
      expect(deliverToFor(kind, { asks: 10, landed: 0 })).toBe('waits-for-the-pane')
    },
  )
})
