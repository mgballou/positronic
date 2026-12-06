import { describe, expect, it } from 'vitest'

import { helperName, isInstanceName, namesFor } from '../src/names.js'
import { agentName } from '../src/primitives.js'

describe('names derived from the instance name', () => {
  it('renames every derived name together', () => {
    const oldNames = { ...namesFor('a'), helper: helperName(agentName('a'), 'task') }
    const newNames = { ...namesFor('b'), helper: helperName(agentName('b'), 'task') }

    expect(newNames).toEqual({
      chatPane: 'b',
      runPane: 'b-runner',
      helperPrefix: 'b-helper-',
      schedulerJobPrefix: 'dev.positronic.b.',
      recallIndexJobLabel: 'dev.positronic.b.recall-index',
      askingSkillName: 'asking-b',
      helper: 'b-helper-task',
    })
    for (const oldName of Object.values(oldNames)) {
      expect(Object.values(newNames)).not.toContain(oldName)
    }
  })

  it('accepts only instance names that leave room for a distinct helper', () => {
    const longest = 'a'.repeat(23)
    expect(isInstanceName(longest)).toBe(true)
    expect(isInstanceName(`${longest}a`)).toBe(false)
    expect(helperName(agentName(longest), 'task')).not.toBe(longest)
  })
})
