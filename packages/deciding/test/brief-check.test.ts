import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { checkBrief } from '../src/index.js'

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'briefs')
const fixture = (name: string): string => readFileSync(join(FIXTURES, name), 'utf8')

const refusedTerms = [
  'money',
  'run-minutes',
  'run-hours',
  'budget',
  'deadline',
  'cutoff',
  'time-box',
  'pace',
  'monitor',
  'watched',
  'supervise',
  'idle',
  'retired',
  'abandon',
] as const

describe('checkBrief', () => {
  it.each(refusedTerms)('refuses %s with a source position', (term) => {
    const result = checkBrief(fixture(`${term}.md`))
    expect(result.refusals).toHaveLength(1)
    expect(result.refusals[0]).toMatchObject({
      line: 9,
      term: term === 'time-box' ? 'time box' : term,
    })
    expect(result.refusals[0]?.column).toBeGreaterThan(0)
  })

  it('refuses a budget header line', () => {
    const result = checkBrief(fixture('budget-header.md'))
    expect(result.refusals[0]?.term).toBe('budget header')
    expect(result.refusals[0]).toMatchObject({ line: 9, column: 1 })
  })

  it('does not treat a bold line about recorded footage as a run budget header', () => {
    expect(checkBrief(fixture('budget-header-edge.md')).ok).toBe(true)
  })

  it('accepts the subject-is-time exception with a reason and records it', () => {
    const result = checkBrief(fixture('subject-time.md'), {
      kind: 'subject-is-time',
      reason: 'This task changes the scheduler window itself.',
    })
    expect(result).toMatchObject({
      ok: true,
      exception: { kind: 'subject-is-time', reason: 'This task changes the scheduler window itself.' },
    })
  })

  it('refuses the subject-is-time exception without a reason', () => {
    const result = checkBrief(fixture('subject-time-no-reason.md'), {
      kind: 'subject-is-time',
    })
    expect(result.refusals).toContainEqual({ line: 1, column: 1, term: 'subject-is-time reason' })
    expect(result.refusals.some(({ term }) => term === 'deadline')).toBe(true)
  })

  it('ignores prohibited terms in code spans and fenced code blocks', () => {
    expect(checkBrief(fixture('code-term.md')).ok).toBe(true)
    expect(checkBrief('Build this parser. `budget` is a code span.\n\n## Check\n```sh\npnpm test\n```').ok).toBe(
      true,
    )
  })

  it('ignores prohibited terms in block quotes and quoted strings', () => {
    expect(checkBrief(fixture('quoted-term.md')).ok).toBe(true)
    expect(checkBrief('Build this parser.\n\n> budget\n\n## Check\n```sh\npnpm test\n```').ok).toBe(
      true,
    )
  })

  it('requires a goal in the first sentence or a Goal heading', () => {
    const result = checkBrief('Background only.\n\n## Check\n```sh\npnpm test\n```')
    expect(result.refusals).toContainEqual({ line: 1, column: 1, term: 'goal' })
  })

  it('accepts a Goal heading when the opening text is context', () => {
    expect(checkBrief('Context for the issue.\n\n## Goal\nBuild a useful parser.\n\n## Check\n```sh\npnpm test\n```').ok).toBe(
      true,
    )
  })

  it('requires a command in a code block under a Check heading', () => {
    const result = checkBrief('Build a useful parser.\n\n## Check\nIt works correctly.')
    expect(result.refusals).toContainEqual({ line: 1, column: 1, term: 'engine-readable check' })
  })

  it('accepts a goal-led brief with a command under Check', () => {
    expect(checkBrief(fixture('goal-led.md')).ok).toBe(true)
  })
})
