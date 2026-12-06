import { describe, expect, it } from 'vitest'
import { runnerSpend } from '../src/calibrate.js'
import { argsFor, whyModelCannotRun } from '../src/task-agent.js'
import { instant } from '../src/primitives.js'

const model = 'gemini-4-hydrogen-high'
const models = [
  'gemini-3.8-flash-high',
  'gemini-3.8-flash-low',
  'gemini-3.8-flash-medium',
  'gemini-4-argon-high',
  'gemini-4-argon-low',
  'gemini-4-argon-medium',
  'gemini-4-hydrogen-high',
  'gemini-4-hydrogen-low',
  'gemini-4-hydrogen-medium',
  'gemini-4-hydrogen-xhigh',
]
const pools = { agy: { concurrency: 2, models } }

describe('Antigravity task harness', () => {
  it('uses native auto, model and effort flags with narrow var and git grants', () => {
    expect(argsFor('agy', { model, effort: 'high' }, '/agent', undefined, ['/repo/.git/index', '/repo/.git/objects'])).toEqual([
      '--mode', 'auto', '--add-dir', '/agent/var', '--add-dir', '/repo/.git/index', '--add-dir', '/repo/.git/objects', '--model', model, '--effort', 'high',
    ])
  })

  it('requires an exact allow-listed model and matching effort suffix', () => {
    expect(whyModelCannotRun({ kind: 'agy', model, effort: 'high', pool: 'agy' }, pools)).toBeNull()
    expect(whyModelCannotRun({ kind: 'agy', model: 'gemini-4-imaginary-high', effort: 'high', pool: 'agy' }, pools)).toContain('exact slug')
    expect(whyModelCannotRun({ kind: 'agy', model, effort: 'medium', pool: 'agy' }, pools)).toContain('disagrees')
  })

  it('records no dollar amount for a seat runner', () => {
    expect(runnerSpend('agy', instant(123))).toEqual({
      kind: 'unmeasured', runner: 'agy',
      why: 'Antigravity uses a logged-in seat; dollar spend is not measured',
    })
  })
})
