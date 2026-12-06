import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { collectSelfCheck } from '../src/index.js'
import type { SelfCheckRecord } from '../src/index.js'

const fixtures = join(dirname(fileURLToPath(import.meta.url)), 'fixtures/self-check')
const readFixture = (name: string) => readFile(join(fixtures, name), 'utf8')

describe('the deciding package self-check export', () => {
  it('reports missing when there is no report', async () => {
    const brief = await readFixture('goal.md')

    const result: SelfCheckRecord = collectSelfCheck({ task: 'task-1', brief, report: undefined })

    expect(result).toMatchObject({ verdict: 'missing', issues: ['report'] })
  })

  it('answers when the report names the brief goal', async () => {
    const [brief, report] = await Promise.all([readFixture('goal.md'), readFixture('answered.json')])

    const result: SelfCheckRecord = collectSelfCheck({ task: 'task-2', brief, report })

    expect(result).toMatchObject({
      goal: 'Read a brief goal, intended result, and check without dictating the work.',
      verdict: 'answered',
      issues: [],
    })
  })
})
