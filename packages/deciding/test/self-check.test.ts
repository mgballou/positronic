import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { collectSelfCheck } from '../src/self-check.js'

const fixtures = join(dirname(fileURLToPath(import.meta.url)), 'fixtures/self-check')
const readFixture = (name: string) => readFile(join(fixtures, name), 'utf8')

describe('collectSelfCheck', () => {
  it('answers when the report names the brief goal', async () => {
    const [brief, report] = await Promise.all([readFixture('goal.md'), readFixture('answered.json')])

    expect(collectSelfCheck({ task: 'task-1', brief, report })).toEqual({
      task: 'task-1',
      goal: 'Read a brief goal, intended result, and check without dictating the work.',
      intendedResult: 'A reader returns the goal, intended result, and check.',
      check: 'pnpm test',
      report: {
        goal: 'Read a brief goal, intended result, and check without dictating the work.',
        intendedResult: 'A reader returns the goal, intended result, and check.',
        resultReached: true,
        check: 'pnpm test',
        checkOutput: 'Tests passed.',
      },
      verdict: 'answered',
      issues: [],
    })
  })

  it('reports the goal issue when the report names another goal', async () => {
    const [brief, report] = await Promise.all([readFixture('goal.md'), readFixture('wrong-goal.json')])

    expect(collectSelfCheck({ task: 'task-2', brief, report })).toMatchObject({
      task: 'task-2',
      verdict: 'wrong-goal',
      issues: ['goal'],
    })
  })

  it('reports malformed when the report is not parseable JSON', async () => {
    const [brief, report] = await Promise.all([readFixture('goal.md'), readFixture('malformed.json')])

    expect(collectSelfCheck({ task: 'task-3', brief, report })).toMatchObject({
      task: 'task-3',
      verdict: 'malformed',
      issues: ['report'],
    })
  })

  it('retains a failed check report as evidence in the verdict', async () => {
    const brief = await readFixture('goal.md')
    const report = JSON.stringify({
      goal: 'Read a brief goal, intended result, and check without dictating the work.',
      intendedResult: 'A reader returns the goal, intended result, and check.',
      resultReached: false,
      check: 'pnpm test',
      checkOutput: 'Tests failed.',
    })

    expect(collectSelfCheck({ task: 'task-6', brief, report })).toMatchObject({
      task: 'task-6',
      check: 'pnpm test',
      report: { resultReached: false, checkOutput: 'Tests failed.' },
      verdict: 'malformed',
      issues: ['resultReached'],
    })
  })

  it('reports the intended result issue when the report names another result', async () => {
    const brief = await readFixture('goal.md')
    const report = JSON.stringify({
      goal: 'Read a brief goal, intended result, and check without dictating the work.',
      intendedResult: 'Something else entirely.',
      resultReached: true,
      check: 'pnpm test',
      checkOutput: 'Tests passed.',
    })

    expect(collectSelfCheck({ task: 'task-8', brief, report })).toMatchObject({
      verdict: 'malformed',
      issues: ['intendedResult'],
    })
  })

})

describe('collectSelfCheck against the check and result', () => {
  it('keeps check identity and report evidence when the check command is unrelated', async () => {
    const brief = await readFixture('goal.md')
    const report = JSON.stringify({
      goal: 'Read a brief goal, intended result, and check without dictating the work.',
      intendedResult: 'A reader returns the goal, intended result, and check.',
      resultReached: true,
      check: 'echo unrelated',
      checkOutput: 'all good',
    })

    expect(collectSelfCheck({ task: 'task-7', brief, report })).toMatchObject({
      check: 'pnpm test',
      report: { check: 'echo unrelated', checkOutput: 'all good' },
      verdict: 'malformed',
      issues: ['check'],
    })
  })
})

describe('collectSelfCheck with no report or no goal', () => {
  it('reports missing when there is no report', async () => {
    const brief = await readFixture('goal.md')

    expect(collectSelfCheck({ task: 'task-4', brief, report: undefined })).toMatchObject({
      task: 'task-4',
      verdict: 'missing',
      issues: ['report'],
    })
  })

  it('reports when the brief has no goal and names the missing fields', async () => {
    const brief = await readFixture('no-goal.md')
    const report = await readFixture('answered.json')

    expect(collectSelfCheck({ task: 'task-5', brief, report })).toEqual({
      task: 'task-5',
      goal: undefined,
      intendedResult: undefined,
      check: undefined,
      report: undefined,
      verdict: 'no-goal',
      issues: ['goal'],
    })
  })
})
