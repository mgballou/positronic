import { describe, expect, it } from 'vitest'
import { SentinelSchema } from '../src/schema.js'
import { checkProducedOutput, checkSentinelChecks, fullFlowRequirement } from '../src/produced.js'
import type { Check, Sentinel } from '../src/schema.js'

const sentinel = (produced: Sentinel['produced']): Sentinel => ({
  task: 'build-site',
  finished_at: '2026-10-11T01:00:00-04:00',
  elapsed_minutes: 12,
  status: 'done',
  outcome: 'Built the site',
  next: null,
  produced,
  checks: [],
})

describe('declared produced items match row output', () => {
  const film = { kind: 'film', title: 'Verification run', path: 'out/run.mp4', lead: 'Passed' } as const
  const screenshot = {
    kind: 'screenshot',
    title: 'Verification screenshot',
    path: 'out/verification.png',
    lead: 'The page rendered',
  } as const

  it('passes declared and present films and verification screenshots', () => {
    expect(checkProducedOutput([film.path, screenshot.path], sentinel([film, screenshot]))).toEqual([])
  })

  it('fails a written film or verification screenshot with no matching declaration', () => {
    expect(checkProducedOutput([film.path, screenshot.path], sentinel([]))).toEqual([
      { kind: 'undeclared-output', path: film.path },
      { kind: 'undeclared-output', path: screenshot.path },
    ])
  })

  it('fails a declared artifact absent from row output', () => {
    expect(checkProducedOutput([], sentinel([film]))).toEqual([
      { kind: 'missing-output', path: film.path },
    ])
  })

  it('accepts empty output when nothing was declared', () => {
    expect(checkProducedOutput([], sentinel([]))).toEqual([])
  })

  it('rejects a film path declared with the screenshot kind', () => {
    expect(checkProducedOutput([film.path], sentinel([{ ...film, kind: 'screenshot' }]))).toEqual([
      { kind: 'undeclared-output', path: film.path },
    ])
  })

  it('ignores ordinary images that are not verification screenshots', () => {
    expect(checkProducedOutput(['out/profile.png'], sentinel([]))).toEqual([])
  })
})

describe('full-flow requirements in task briefs', () => {
  it('reads an explicitly named flow and leaves briefs without one optional', () => {
    expect(fullFlowRequirement('Build the feature.\nFull flow: install and start')).toBe('install and start')
    expect(fullFlowRequirement('Build the feature and check the changed files.')).toBeNull()
  })
})

describe('a done sentinel carries the checks its brief requires', () => {
  const selfCheck: Check = {
    kind: 'self-check',
    name: 'against the brief',
    result: 'passed',
    evidence: 'pnpm check: 412 passed',
  }
  const flow: Check = {
    kind: 'full-flow',
    name: 'install and start',
    result: 'passed',
    evidence: 'scratch HOME install started the instance',
  }
  const withChecks = (checks: Check[] | undefined): Sentinel =>
    checks === undefined ? sentinel([]) : { ...sentinel([]), checks }

  it('fails a sentinel with no recorded checks', () => {
    expect(checkSentinelChecks(withChecks(undefined), { fullFlow: null })).toEqual([
      { kind: 'missing-self-check' },
    ])
    expect(checkSentinelChecks(withChecks([]), { fullFlow: null })).toEqual([
      { kind: 'missing-self-check' },
    ])
  })

  it('fails a failed self-check', () => {
    expect(
      checkSentinelChecks(withChecks([{ ...selfCheck, result: 'failed' }]), { fullFlow: null }),
    ).toEqual([{ kind: 'failed-check', name: 'against the brief' }])
  })

  it('fails when the full flow the brief names was not run', () => {
    expect(
      checkSentinelChecks(withChecks([selfCheck]), { fullFlow: 'install and start' }),
    ).toEqual([{ kind: 'missing-full-flow', name: 'install and start' }])
  })

  it('passes a self-check and the named full flow', () => {
    expect(
      checkSentinelChecks(withChecks([selfCheck, flow]), { fullFlow: 'install and start' }),
    ).toEqual([])
  })
})

describe('a film sentinel carrying `shows`', () => {
  // Shape copied from what an external sentinel writer emits for a film: `shows` is the author's one-sentence account of its stills.
  const withShows = {
    task: 'film-lab',
    finished_at: '2026-11-13T01:00:00-05:00',
    elapsed_minutes: 42,
    status: 'done',
    outcome: 'Built the film lab',
    next: null,
    produced: [{
      kind: 'film',
      title: 'Film lab run',
      path: 'out/lab-run.mp4',
      lead: 'Watch the second title card settle',
      shows: 'A title card fades in over a street at dusk, holds, and cuts to the next shot.',
    }],
    checks: [],
  }

  it('parses with its `shows` and keeps it', () => {
    expect(SentinelSchema.parse(withShows).produced[0]).toMatchObject({ kind: 'film', shows: withShows.produced[0]!.shows })
  })

  it('still parses a film with no `shows`', () => {
    const { kind, title, path, lead } = withShows.produced[0]!
    expect(SentinelSchema.parse({ ...withShows, produced: [{ kind, title, path, lead }] }).produced).toHaveLength(1)
  })

  it('refuses an empty `shows`', () => {
    expect(() => SentinelSchema.parse({ ...withShows, produced: [{ ...withShows.produced[0], shows: '' }] })).toThrow()
  })
})
