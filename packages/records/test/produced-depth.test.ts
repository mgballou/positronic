import { describe, expect, it } from 'vitest'
import { checkProducedOutput } from '../src/produced.js'
import { generatedSchemas } from '../src/json-schema.js'
import { RecordSchemas } from '../src/schema.js'
import { EMPTY_RUN_STATE } from '../../deciding/src/event.js'
import type { RunState } from '../../deciding/src/event.js'
import type { RecapData, RecapFacts } from '../../deciding/src/recap.js'
import {
  NO_FACTS,
  finishedLine,
  isClean,
  missingFrom,
  missingLine,
  presentNames,
  recapDataFor,
  recapFactsFor,
  validateRecap,
} from '../../deciding/src/recap.js'
import {
  costPerPoint,
  agentName,
  instant,
  mins,
  percent,
  taskId,
  zone,
} from '../../deciding/src/primitives.js'
import type { Sentinel } from '../src/schema.js'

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

const film = {
  kind: 'film',
  title: 'Verification run',
  path: 'out/run.mp4',
  lead: 'Passed',
} as const

const screenshot = {
  kind: 'screenshot',
  title: 'Verification image',
  path: 'out/verification.png',
  lead: 'Rendered',
} as const

describe('checkProducedOutput path boundaries', () => {
  it.each(['out/verification.JPG', 'out/verification.jpeg', 'out/screenshot.webp', 'out/screenshot.GIF'])(
    'recognizes verification image %s case-insensitively',
    (path) => {
      expect(checkProducedOutput([path], sentinel([]))).toEqual([
        { kind: 'undeclared-output', path },
      ])
    },
  )

  it('requires the recognized extension to end the path', () => {
    expect(
      checkProducedOutput(['out/verification.png.backup', 'out/run.mp4.tmp', 'out/report.json'], sentinel([])),
    ).toEqual([])
  })

  it('recognizes uppercase film extensions', () => {
    expect(checkProducedOutput(['out/RUN.MP4'], sentinel([]))).toEqual([
      { kind: 'undeclared-output', path: 'out/RUN.MP4' },
    ])
  })

  it('matches paths exactly and reports output problems before missing declarations', () => {
    const declared = { ...film, path: 'out/Run.mp4' }
    expect(checkProducedOutput(['out/run.mp4'], sentinel([declared]))).toEqual([
      { kind: 'undeclared-output', path: 'out/run.mp4' },
      { kind: 'missing-output', path: 'out/Run.mp4' },
    ])
  })

  it('rejects a recognized screenshot declared as a film', () => {
    expect(
      checkProducedOutput([screenshot.path], sentinel([{ ...screenshot, kind: 'film' }])),
    ).toEqual([{ kind: 'undeclared-output', path: screenshot.path }])
  })

  it('reports absent declarations of non-file produced kinds too', () => {
    const finding = { kind: 'finding', title: 'Issue', path: 'notes/finding.md', lead: 'A flaw' } as const
    const review = {
      kind: 'review',
      title: 'Review',
      path: 'reports/review.md',
      url: 'https://example.test/review',
    } as const
    expect(checkProducedOutput([], sentinel([finding, review]))).toEqual([
      { kind: 'missing-output', path: finding.path },
      { kind: 'missing-output', path: review.path },
    ])
  })
})

describe('generated JSON Schema contract', () => {
  it('has one generated entry for every record schema', () => {
    expect(Object.keys(generatedSchemas).sort()).toEqual(Object.keys(RecordSchemas).sort())
  })

  it('uses Draft 2020-12 input schema with required and optional queue row fields', () => {
    expect(generatedSchemas.queueRow).toMatchObject({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      additionalProperties: false,
      required: ['id', 'budget', 'minutes', 'lock', 'brief'],
      properties: {
        id: { type: 'string', pattern: '^[a-z][a-z0-9_-]{0,31}$' },
        project: { type: 'string', minLength: 1 },
      },
    })
    expect(generatedSchemas.queueRow?.required).not.toContain('project')
  })
})

const seeded = (): RunState =>
  EMPTY_RUN_STATE({
    zone: zone('America/New_York'),
    rate: costPerPoint(0.39),
    ceiling: percent(85),
    deadline: instant(1_787_486_400_000),
    concurrency: 3,
    idleSpan: mins(20),
    refill: false,
    recapWait: mins(10),
  })

const facts = (overrides: Partial<RecapFacts> = {}): RecapFacts => ({
  expected: [],
  present: [],
  dropped: [],
  unstarted: [],
  complete: true,
  ...overrides,
})

const builtRecap = (): RecapData => recapDataFor(seeded())

describe('recap facts preserve sentinel and queue distinctions', () => {
  it('uses empty outcome and null next defaults, marking only an unstarted task elsewhere', () => {
    const state: RunState = {
      ...seeded(),
      owed: [taskId('started'), taskId('outside')],
      started: [taskId('started')],
      sentinels: [
        { task: taskId('started'), seenAt: instant(1) },
        { task: taskId('outside'), seenAt: instant(2) },
      ],
    }
    expect(recapFactsFor(state).present).toEqual([
      { task: taskId('started'), outcome: '', next: null },
      { task: taskId('outside'), outcome: '', next: null, elsewhere: true },
    ])
  })

  it('lets a sentinel win over abandonment and ignores abandonment outside the owed set', () => {
    const state: RunState = {
      ...seeded(),
      owed: [taskId('landed')],
      started: [taskId('landed')],
      sentinels: [{ task: taskId('landed'), seenAt: instant(1), outcome: 'done' }],
      abandoned: [
        { task: taskId('landed'), why: 'already-finished', at: instant(2) },
        { task: taskId('stranger'), why: 'agent-crashed', at: instant(3) },
      ],
    }
    expect(recapFactsFor(state).dropped).toEqual([])
    expect(recapFactsFor(state).complete).toBe(true)
  })

  it('does not call an abandoned task unstarted', () => {
    const state: RunState = {
      ...seeded(),
      owed: [taskId('abandoned')],
      abandoned: [{ task: taskId('abandoned'), why: 'pane-closed', at: instant(3) }],
    }
    expect(recapFactsFor(state)).toMatchObject({
      dropped: [{ task: taskId('abandoned'), why: 'pane-closed', at: instant(3) }],
      unstarted: [],
    })
  })

  it('includes held details only for owed tasks that remain unstarted', () => {
    const state: RunState = {
      ...seeded(),
      owed: [taskId('held'), taskId('started')],
      started: [taskId('started')],
      heldRows: [
        { task: taskId('held'), cwd: '/work/held', file: 'queue.json', why: 'bad cwd' },
        { task: taskId('started'), cwd: '/work/started', file: 'queue.json', why: 'already running' },
        { task: taskId('stranger'), cwd: '/work/stranger', file: 'queue.json', why: 'not owed' },
      ],
    }
    expect(recapFactsFor(state).held).toEqual([{ task: taskId('held'), why: 'bad cwd' }])
    expect(recapFactsFor(seeded())).not.toHaveProperty('held')
  })

  it('lists only sentinel task names and retains the shared empty facts value', () => {
    expect(presentNames(facts({ present: [{ task: taskId('a'), outcome: '', next: null }] }))).toEqual([
      taskId('a'),
    ])
    expect(presentNames(NO_FACTS)).toEqual([])
  })

  it('is not clean when the run is incomplete even without dropped or unstarted rows', () => {
    expect(isClean(facts({ expected: [taskId('a')], complete: false }))).toBe(false)
  })

  it('keeps missing names in claim order', () => {
    expect(
      missingFrom(
        facts({
          expected: [taskId('b'), taskId('a'), taskId('c')],
          present: [{ task: taskId('a'), outcome: '', next: null }],
          complete: false,
        }),
      ),
    ).toEqual([taskId('b'), taskId('c')])
  })
})

describe('recap rendering boundary values', () => {
  it('normalizes outcome punctuation and spells out an empty next step and outside completion', () => {
    expect(
      finishedLine(
        facts({
          expected: [taskId('a')],
          present: [
            { task: taskId('a'), outcome: 'Already done!  ', next: '', elsewhere: true },
          ],
        }),
      ),
    ).toContain('finished outside this run, and never started by it. Already done! Next: nothing.')
    expect(
      finishedLine(
        facts({ expected: [taskId('b')], present: [{ task: taskId('b'), outcome: 'Done?', next: null }] }),
      ),
    ).toContain('Done? Next: nothing.')
    expect(
      finishedLine(
        facts({ expected: [taskId('c')], present: [{ task: taskId('c'), outcome: 'Done.', next: null }] }),
      ),
    ).toContain('Done. Next: nothing.')
  })

  it.each([
    ['no-signal-past-backstop', 'went quiet past its backstop'],
    ['pane-closed', 'its pane closed'],
    ['agent-crashed', 'the agent crashed'],
    ['prompt-never-landed', 'the prompt never landed'],
    ['already-finished', 'it had already written its sentinel'],
    ['quiet-after-nudge', 'it went quiet, was nudged, and stayed quiet'],
  ] as const)('renders abandonment reason %s as readable text', (why, wording) => {
    expect(
      missingLine(
        facts({
          expected: [taskId('a')],
          dropped: [{ task: taskId('a'), why, at: instant(1) }],
          complete: true,
        }),
      ),
    ).toContain(wording)
  })

  it('distinguishes an incomplete run with nothing dropped or unstarted', () => {
    expect(missingLine(facts({ expected: [taskId('a')], complete: false }))).toBe(
      'Nothing was given up on, and the run is not over — see what is still going.',
    )
  })

  it('renders dropped, unheld and held work together without duplicating held names', () => {
    const line = missingLine(
      facts({
        expected: [taskId('dropped'), taskId('queued'), taskId('held')],
        dropped: [{ task: taskId('dropped'), why: 'pane-closed', at: instant(1) }],
        unstarted: [taskId('queued'), taskId('held')],
        held: [{ task: taskId('held'), why: 'runner directory is untrusted' }],
        complete: true,
      }),
    )
    expect(line).toContain('dropped')
    expect(line).toContain('queued')
    expect(line).toContain('held — runner directory is untrusted')
    expect(line.match(/  - held —/g)).toHaveLength(1)
  })
})

describe('recapDataFor projects boundary records', () => {
  it('copies refused rows and undelivered prompt details', () => {
    const state: RunState = {
      ...seeded(),
      refusedRows: [
        { row: 'one', why: 'agent name is too long' },
        { row: 'two', why: 'working directory is missing' },
      ],
      undelivered: [{ prompt: 'build-recap', to: agentName('codex'), why: 'socket closed', at: instant(5) }],
    }
    const recap = recapDataFor(state)
    expect(recap.refusedRows).toEqual(state.refusedRows)
    expect(recap.refusedRows[0]).not.toBe(state.refusedRows[0])
    expect(recap.undelivered).toEqual(state.undelivered)
    expect(recap.undelivered[0]).not.toBe(state.undelivered[0])
  })

  it('preserves unsettled null, settled value, and stopped state', () => {
    expect(recapDataFor(seeded()).settled).toBeNull()
    const state: RunState = {
      ...seeded(),
      settled: {
        dirty: ['packages/records/test/produced-depth.test.ts'],
        push: { kind: 'up-to-date' },
        at: instant(7),
      },
      stopped: {
        at: instant(8),
        by: { kind: 'human', via: 'cli' },
      },
    }
    expect(recapDataFor(state).settled).toEqual(state.settled)
    expect(recapDataFor(state).stopped).toEqual(state.stopped)
  })
})

describe('validateRecap diagnostics', () => {
  it('reports exact count mismatches in stable order and checks the opposite complete direction', () => {
    const recap = builtRecap()
    const tampered: RecapData = {
      ...recap,
      counts: { finished: 3, queued: recap.counts.queued, needsHim: 2 },
      waiting: [{ id: 1 }],
      ran: [
        {
          task: taskId('a'),
          completion: { kind: 'finished', at: instant(1), outcome: 'done', next: null },
          spend: { kind: 'unmeasured', why: 'no transcript' },
        },
      ],
      facts: { ...recap.facts, complete: false },
    }
    expect(validateRecap(tampered)).toEqual([
      { kind: 'count-disagrees', field: 'needsHim', said: 2, is: 1 },
      { kind: 'count-disagrees', field: 'finished', said: 3, is: 1 },
      { kind: 'facts-disagree', field: 'complete', said: false, is: true },
    ])
  })
})
