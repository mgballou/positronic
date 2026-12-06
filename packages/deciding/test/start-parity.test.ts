import { expect, it } from 'vitest'
import { standingStartFor } from '../src/helper.js'

it('builds the standing Claude pane flags from configured model and effort', () => {
  const start = standingStartFor({ kind: 'claude', model: 'claude-opus-5-5', effort: 'high' })
  expect(start.kind).toBe('claude')
  expect(start.args).toContain('claude-opus-5-5')
  expect(start.args).toContain('high')
})
