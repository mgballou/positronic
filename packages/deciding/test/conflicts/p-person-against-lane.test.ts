/**
 * Conflict row P, the run pane: a daemon prompt never lands in the chat. The
 * run pane takes daemon prompts, and the chat inbox holds machine messages
 * while the person types (proposal 007, row P).
 * The inbox half is in packages/runtime.
 */

import { describe, expect, it } from 'vitest'

import { PROMPT_KINDS, deliverToFor } from '../../src/index.js'

describe('P: a daemon prompt never reaches the chat pane', () => {
  it.each(PROMPT_KINDS)('sends %s to a helper or waits for its pane', (kind) => {
    expect(['helper', 'waits-for-the-pane']).toContain(deliverToFor(kind, undefined))
  })

  it.each(['continue-after-limit', 'task-brief', 'sentinel-refused'] as const)(
    'keeps task-directed %s with its task pane after refusals',
    (kind) => {
      expect(deliverToFor(kind, { asks: 10, landed: 0 })).toBe('waits-for-the-pane')
    },
  )
})
