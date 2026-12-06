import { execFile } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { describe, expect, it } from 'vitest'

const root = join(dirname(fileURLToPath(import.meta.url)), '../../..')
const fixtures = join(root, 'packages/deciding/test/fixtures/briefs')
const goalFixtures = join(root, 'packages/deciding/test/fixtures/goal-briefs')
const bin = join(root, 'apps/cli/src/bin.ts')
const tsx = join(root, 'node_modules/.bin/tsx')
const exec = promisify(execFile)

const run = (args: string[]) => exec(tsx, [bin, 'brief', 'check', ...args], { cwd: root, encoding: 'utf8' })

const refusedFixtures = [
  'abandon',
  'budget-header',
  'budget',
  'cutoff',
  'deadline',
  'idle',
  'money',
  'monitor',
  'pace',
  'retired',
  'run-hours',
  'run-minutes',
  'supervise',
  'time-box',
  'watched',
] as const

describe('positronic brief check', () => {
  it.each(refusedFixtures)('refuses %s and prints its source line', async (name) => {
    const failure = await run([join(fixtures, `${name}.md`)]).then(
      () => null,
      (error: unknown) => error as { code?: number; stdout?: string; stderr?: string },
    )

    expect(failure?.code).toBe(1)
    expect(`${failure?.stdout ?? ''}${failure?.stderr ?? ''}`).toMatch(/line 9:/i)
  })

  it('accepts a goal-led brief and exits zero', async () => {
    const result = await run([join(fixtures, 'goal-led.md')])
    expect(result.stdout).toContain('Brief check passed')
  })

  it('prints the goal, intended result, and check for a complete goal brief', async () => {
    const result = await run([join(goalFixtures, 'goal-led.md')])

    expect(result.stdout).toContain(
      'Goal: Read a brief goal, intended result, and check without dictating the work.',
    )
    expect(result.stdout).toContain(
      'Intended result: A reader returns those three parts, and the self-check reports against the goal.',
    )
    expect(result.stdout).toContain('Check: pnpm test')
  })

  it('prints missing goal fields when an accepted brief is incomplete', async () => {
    const result = await run([join(fixtures, 'goal-led.md')])

    expect(result.stdout).toContain('Missing goal fields: intended result')
  })

  it.each(['budget-header-edge', 'code-term', 'quoted-term'] as const)('accepts %s', async (name) => {
    const result = await run([join(fixtures, `${name}.md`)])
    expect(result.stdout).toContain('Brief check passed')
  })

  it('accepts a subject-is-time exception when given a reason', async () => {
    const result = await run([
      join(fixtures, 'subject-time.md'),
      '--subject-is-time',
      'This task changes the scheduler window itself.',
    ])
    expect(result.stdout).toContain('subject-is-time exception')
  })

  it('rejects a subject-is-time exception without a reason', async () => {
    const failure = await run([join(fixtures, 'subject-time-no-reason.md'), '--subject-is-time']).then(
      () => null,
      (error: unknown) => error as { code?: number; stdout?: string; stderr?: string },
    )

    expect(failure?.code).toBe(1)
    expect(`${failure?.stdout ?? ''}${failure?.stderr ?? ''}`).toContain('subject-is-time reason')
  })
})
