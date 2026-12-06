/**
 * §5.4, Proposal recaps-and-reports.md:179 (RR01).
 *
 * RR01 requirement: "renderRecap prints every recap record field once — Unit: a test
 * walks the RecapData type and fails when a field has no place in the renderer, as
 * core's fitness package does; a record with every field set renders each value once."
 *
 * If a recap renderer exists, asserts every RecapData field is placed.
 * If not yet built, marks the test `it.todo` with the RR01 reference.
 */

import { describe, expect, it } from 'vitest'

import { instant, taskId } from '../../src/primitives.js'
import type { RecapData } from '../../src/recap.js'

/** All fields declared on RecapData (§5.4 and packages/deciding/src/recap.ts). */
export const RECAP_DATA_FIELDS = [
  'counts',
  'ran',
  'broke',
  'waiting',
  'seeds',
  'carried',
  'ambiguities',
  'refusedRows',
  'settled',
  'undelivered',
  'stillGoing',
  'stopped',
  'facts',
  'artifactLinks',
  'laneBudgetProjection',
  'routing',
] as const

export type RecapField = (typeof RECAP_DATA_FIELDS)[number]

export type RecapFieldCheckResult = {
  readonly placed: readonly string[]
  readonly unplaced: readonly string[]
  readonly allPlaced: boolean
}

/**
 * Check whether a recap renderer places each expected RecapData field.
 * Inspects rendered text for each field's distinctive content/marker.
 */
export function findUnplacedRecapFields(
  renderer: (data: RecapData) => string,
  sampleData: RecapData,
  expectedFieldMarkers: Readonly<Record<string, string>>,
): RecapFieldCheckResult {
  const rendered = renderer(sampleData)
  const placed: string[] = []
  const unplaced: string[] = []

  for (const [field, marker] of Object.entries(expectedFieldMarkers)) {
    if (rendered.includes(marker)) {
      placed.push(field)
    } else {
      unplaced.push(field)
    }
  }

  return {
    placed,
    unplaced,
    allPlaced: unplaced.length === 0,
  }
}

/**
 * Assert that every expected RecapData field is placed by the renderer.
 * Throws naming all unplaced fields if any are missing.
 */
export function assertEveryRecapFieldPlaced(
  renderer: (data: RecapData) => string,
  sampleData: RecapData,
  expectedFieldMarkers: Readonly<Record<string, string>>,
): void {
  const result = findUnplacedRecapFields(renderer, sampleData, expectedFieldMarkers)
  if (!result.allPlaced) {
    throw new Error(
      `Recap renderer failed RR01 fitness check: unrendered fields [${result.unplaced.join(', ')}]`,
    )
  }
}

const NOW = instant(1763355600000)

/** Sample fixture with distinct sentinel tokens for each field of RecapData. */
export const SAMPLE_RECAP_DATA: RecapData = {
  counts: {
    finished: 42,
    queued: 7,
    needsHim: 3,
  },
  ran: [
    {
      task: taskId('task-1'),
      completion: {
        kind: 'finished',
        at: NOW,
        outcome: 'done',
        next: null,
      },
      spend: { kind: 'unmeasured', why: 'synthetic-spend-sentinel' },
    },
  ],
  broke: [
    {
      what: 'broken-step-sentinel',
      at: NOW,
      fault: { kind: 'agent-busy', agent: 'test-agent', resends: 1 },
    },
  ],
  waiting: [
    {
      id: 101,
    },
  ],
  seeds: [{ what: 'seed-idea-sentinel' }],
  carried: [{ what: 'carried-item-sentinel' }],
  ambiguities: [
    {
      name: 'ambiguity-name-sentinel',
      chose: 'chose-a',
      alsoNamed: ['b'],
      at: NOW,
    },
  ],
  refusedRows: [{ row: 'refused-row-sentinel', why: 'bad cwd' }],
  settled: {
    dirty: ['dirty-file-sentinel'],
    push: { kind: 'pushed', commits: 1 },
    at: NOW,
  },
  undelivered: [
    {
      prompt: 'undelivered-prompt-sentinel',
      to: 'assistant',
      why: 'busy',
      at: NOW,
    },
  ],
  stillGoing: [
    {
      task: taskId('still-going-task-sentinel'),
      since: NOW,
      by: instant(1763384400000),
    },
  ],
  stopped: {
    at: NOW,
    by: { kind: 'schedule' },
  },
  facts: {
    expected: [taskId('fact-expected-sentinel')],
    present: [],
    dropped: [],
    unstarted: [],
    complete: true,
  },
  artifactLinks: [
    {
      task: taskId('artifact-link-task-sentinel'),
      kind: 'finding',
      title: 'Finding Title',
      path: 'docs/findings/f1.md',
      href: 'file:///path',
    },
  ],
  laneBudgetProjection: [
    {
      lane: 'lane-budget-projection-sentinel',
      billingKind: 'subscription',
      spent: 10,
      whole: 100,
      unit: 'usd',
      timeline: {
        startsAt: NOW,
        resetsAt: instant(1763960400000),
        daysLeft: 7,
      },
      forecast: {
        answer: 'yes',
        spentPct: 10,
        projectedPct: 80,
        margin: 20,
        cycle: { startsAt: NOW, endsAt: instant(1763960400000) },
        reading: null,
        why: 'forecast-ok',
      },
    },
  ],
  routing: [
    {
      kind: 'routing.resolved',
      task: taskId('routing-projection-task-sentinel'),
      workKind: 'code',
      model: 'claude-sonnet-5-5',
      effort: 'high',
      source: 'table',
      at: NOW,
    },
  ],
}

/** Mapping of field names to the distinct markers present in SAMPLE_RECAP_DATA. */
export const SAMPLE_FIELD_MARKERS: Readonly<Record<RecapField, string>> = {
  counts: '42 finished',
  ran: 'task-1',
  broke: 'broken-step-sentinel',
  waiting: 'Waiting: 101',
  seeds: 'seed-idea-sentinel',
  carried: 'carried-item-sentinel',
  ambiguities: 'ambiguity-name-sentinel',
  refusedRows: 'refused-row-sentinel',
  settled: 'dirty-file-sentinel',
  undelivered: 'undelivered-prompt-sentinel',
  stillGoing: 'still-going-task-sentinel',
  stopped: 'Stopped at: 1763355600000',
  facts: 'fact-expected-sentinel',
  artifactLinks: 'artifact-link-task-sentinel',
  laneBudgetProjection: 'lane-budget-projection-sentinel',
  routing: 'routing-projection-task-sentinel',
}

describe('RecapData renderer completeness (RR01)', () => {
  // Positronic has not implemented the RR01 recap renderer on main yet.
  // Per brief instruction 3: "if not, mark the test it.todo with the RR01 reference."
  it.todo(
    'RR01: renderRecap prints every recap record field once (proposals/recaps-and-reports.md:179)',
  )
})

describe('self-tests for recap field fitness check', () => {
  it('self-test: passes when a renderer places every RecapData field', () => {
    // Fake renderer that places all 16 fields
    const completeRenderer = (data: RecapData): string => {
      const parts = [
        `Counts: ${data.counts.finished} finished, ${data.counts.queued} queued`,
        `Ran: ${data.ran.map((r) => r.task).join(', ')}`,
        `Broke: ${data.broke.map((b) => b.what).join(', ')}`,
        `Waiting: ${data.waiting.map((w) => w.id).join(', ')}`,
        `Seeds: ${data.seeds.map((s) => s.what).join(', ')}`,
        `Carried: ${data.carried.map((c) => c.what).join(', ')}`,
        `Ambiguities: ${data.ambiguities.map((a) => a.name).join(', ')}`,
        `Refused: ${data.refusedRows.map((r) => r.row).join(', ')}`,
        `Settled: ${data.settled?.dirty.join(', ')}`,
        `Undelivered: ${data.undelivered.map((u) => u.prompt).join(', ')}`,
        `Still going: ${data.stillGoing.map((s) => s.task).join(', ')}`,
        `Stopped at: ${data.stopped?.at}`,
        `Facts: ${data.facts.expected.join(', ')}`,
        `Artifacts: ${data.artifactLinks?.map((a) => a.task).join(', ')}`,
        `Budgets: ${data.laneBudgetProjection?.map((b) => b.lane).join(', ')}`,
        `Routing: ${data.routing?.map((r) => r.task).join(', ')}`,
      ]
      return parts.join('\n')
    }

    const check = findUnplacedRecapFields(
      completeRenderer,
      SAMPLE_RECAP_DATA,
      SAMPLE_FIELD_MARKERS,
    )
    expect(check.allPlaced).toBe(true)
    expect(check.unplaced).toEqual([])
    expect(() =>
      assertEveryRecapFieldPlaced(completeRenderer, SAMPLE_RECAP_DATA, SAMPLE_FIELD_MARKERS),
    ).not.toThrow()
  })

  it('self-test: fails and names the unplaced fields when a renderer omits a field', () => {
    // Fake renderer that omits 'broke' and 'undelivered'
    const incompleteRenderer = (data: RecapData): string => {
      const parts = [
        `Counts: ${data.counts.finished} finished`,
        `Ran: ${data.ran.map((r) => r.task).join(', ')}`,
        // OMITTED: broke
        `Waiting: ${data.waiting.map((w) => w.id).join(', ')}`,
        `Seeds: ${data.seeds.map((s) => s.what).join(', ')}`,
        `Carried: ${data.carried.map((c) => c.what).join(', ')}`,
        `Ambiguities: ${data.ambiguities.map((a) => a.name).join(', ')}`,
        `Refused: ${data.refusedRows.map((r) => r.row).join(', ')}`,
        `Settled: ${data.settled?.dirty.join(', ')}`,
        // OMITTED: undelivered
        `Still going: ${data.stillGoing.map((s) => s.task).join(', ')}`,
        `Stopped at: ${data.stopped?.at}`,
        `Facts: ${data.facts.expected.join(', ')}`,
        `Artifacts: ${data.artifactLinks?.map((a) => a.task).join(', ')}`,
        `Budgets: ${data.laneBudgetProjection?.map((b) => b.lane).join(', ')}`,
        `Routing: ${data.routing?.map((r) => r.task).join(', ')}`,
      ]
      return parts.join('\n')
    }

    const check = findUnplacedRecapFields(
      incompleteRenderer,
      SAMPLE_RECAP_DATA,
      SAMPLE_FIELD_MARKERS,
    )
    expect(check.allPlaced).toBe(false)
    expect(check.unplaced).toContain('broke')
    expect(check.unplaced).toContain('undelivered')

    expect(() =>
      assertEveryRecapFieldPlaced(
        incompleteRenderer,
        SAMPLE_RECAP_DATA,
        SAMPLE_FIELD_MARKERS,
      ),
    ).toThrowError(/unrendered fields \[broke, undelivered\]/)
  })
})
