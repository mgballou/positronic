import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { checkReport, prescribedSteps, readGoal } from '../src/index.js'

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'goal-briefs')
const fixture = (name: string): string => readFileSync(join(FIXTURES, name), 'utf8')
const reportFixture = (name: string): { goal: string; intendedResult: string; resultReached: boolean; check: string; checkOutput: string } =>
  JSON.parse(fixture(name)) as { goal: string; intendedResult: string; resultReached: boolean; check: string; checkOutput: string }

describe('readGoal', () => {
  it('reads a goal, intended result, and engine-readable check from a goal-led brief', () => {
    expect(readGoal(fixture('goal-led.md'))).toEqual({
      ok: true,
      goal: 'Read a brief goal, intended result, and check without dictating the work.',
      intendedResult: 'A reader returns those three parts, and the self-check reports against the goal.',
      check: 'pnpm test',
    })
  })

  it('reports that a missing check prevents reading a complete brief', () => {
    expect(readGoal(fixture('missing-check.md'))).toEqual({
      ok: false,
      missing: ['check'],
    })
  })
})

describe('prescribedSteps', () => {
  it('returns numbered how-steps for a reviewer without rejecting the brief', () => {
    expect(prescribedSteps(fixture('prescribed-steps.md'))).toEqual([
      { number: 1, text: 'Run the brief through the reader first.' },
      { number: 2, text: 'Then edit the output until the fixture matches.' },
      { number: 3, text: 'Use the command `pnpm test` to verify the change.' },
    ])
  })

  it('leaves a goal-led brief free of prescribed how-steps', () => {
    expect(prescribedSteps(fixture('goal-led.md'))).toEqual([])
  })
})

describe('checkReport', () => {
  const brief = { goal: 'Read a brief goal, intended result, and check without dictating the work.', intendedResult: 'A reader returns those three parts, and the self-check reports against the goal.', check: 'pnpm test' }

  it('accepts a self-check that answers the goal and includes the check output', () => {
    expect(
      checkReport(brief, reportFixture('self-check-answers-goal.json')),
    ).toEqual({ ok: true, issues: [] })
  })

  it('rejects a self-check that reports the result was not reached', () => {
    expect(checkReport(brief, {
      ...reportFixture('self-check-answers-goal.json'), resultReached: false,
    })).toEqual({ ok: false, issues: ['resultReached'] })
  })

  it('rejects a self-check written against a different intended result', () => {
    expect(checkReport(brief, { ...reportFixture('self-check-answers-goal.json'), intendedResult: 'Something else.' }))
      .toEqual({ ok: false, issues: ['intendedResult'] })
  })

  it('rejects evidence attributed to a different check', () => {
    const report = { ...reportFixture('self-check-answers-goal.json'), check: 'echo unrelated' }
    expect(checkReport(brief, report))
      .toEqual({ ok: false, issues: ['check'] })
  })

  it('rejects a self-check that reports against a different goal', () => {
    expect(
      checkReport(brief, reportFixture('self-check-wrong-goal.json')),
    ).toEqual({ ok: false, issues: ['goal'] })
  })
})
