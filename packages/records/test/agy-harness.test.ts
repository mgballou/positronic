import { describe, expect, it } from 'vitest'
import { ConfigHarnessSchema, QueueRowSchema } from '../src/schema.js'

describe('agy records', () => {
  it('accepts agy as a configured harness and as a queue agent kind', () => {
    expect(ConfigHarnessSchema.parse('agy')).toBe('agy')
    expect(QueueRowSchema.safeParse({
      id: 'agy-task', budget: 4, minutes: 30, lock: null, brief: 'briefs/task.md', cwd: '/tmp/task',
      agent: { kind: 'agy', model: 'gemini-4-hydrogen-high', effort: 'high', pool: 'agy' },
    }).success).toBe(true)
  })
})
