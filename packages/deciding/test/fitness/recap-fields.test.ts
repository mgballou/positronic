import { describe, expect, it } from 'vitest'

import { instant, taskId } from '../../src/primitives.js'
import type { RecapData } from '../../src/recap.js'

import { renderRecap } from '../../../../renderers/recap/index.js'

const NOW = instant(1763355600000)

/** Sample fixture with distinct sentinel tokens for each field of RecapData. */
const sample: Required<RecapData> = {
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
        outcome: 'unique-outcome',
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
  chatShare: 'chat-share-sentinel',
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
const markers: Record<keyof RecapData, string> = {
  counts: '42 finished',
  ran: 'unique-outcome',
  broke: 'broken-step-sentinel',
  waiting: 'Decision 101',
  seeds: 'seed-idea-sentinel',
  carried: 'carried-item-sentinel',
  ambiguities: 'ambiguity-name-sentinel',
  refusedRows: 'refused-row-sentinel',
  settled: 'dirty-file-sentinel',
  undelivered: 'undelivered-prompt-sentinel',
  stillGoing: 'still-going-task-sentinel',
  stopped: 'Stopped by schedule',
  facts: 'fact-expected-sentinel',
  artifactLinks: 'artifact-link-task-sentinel',
  laneBudgetProjection: 'lane-budget-projection-sentinel',
  chatShare: 'chat-share-sentinel',
  routing: 'routing-projection-task-sentinel',
}

describe('renderRecap', () => {
  it.each(['markdown', 'html'] as const)('places every RecapData field once in %s', (format) => {
    const output = renderRecap(sample)[format]
    for (const [field, marker] of Object.entries(markers)) {
      expect(output.split(marker), field).toHaveLength(2)
    }
    expect(output.indexOf('Decision 101')).toBeLessThan(output.indexOf('task-1'))
    expect(output.indexOf('task-1')).toBeLessThan(output.indexOf('broken-step-sentinel'))
    expect(output.indexOf('broken-step-sentinel')).toBeLessThan(output.indexOf(sample.chatShare))
  })

  it('prints the spend line a row carries, with its models', () => {
    const spendLine = '$2.00 total (alpha $0.50 10 input tokens)'
    const { html } = renderRecap({ ...sample, ran: [{ ...sample.ran[0]!, spendLine }] })
    expect(html).toContain(`task-1 — ${spendLine}`)
    expect(html).not.toContain('synthetic-spend-sentinel')
  })

  it('keeps task prose inert and links pictures without loading them', () => {
    const link = { ...sample.artifactLinks[0]!, kind: 'screenshot' as const, title: 'Preview', href: 'https://example.org/a (1).png' }
    const { html, markdown } = renderRecap({
      ...sample, seeds: [{ what: '<script>![](bad)</script> left | right' }],
      artifactLinks: [link, { ...link, href: 'javascript:alert(1)' }],
    })
    expect(html).toContain('name="viewport"')
    expect(html).toContain(`http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"`)
    expect(html).toContain('&lt;script&gt;')
    expect(html).not.toMatch(/<script|<img|javascript:| src=/i)
    expect(html).toContain('href="https://example.org/a%20%281%29.png"')
    expect(markdown).toContain('[Preview](https://example.org/a%20%281%29.png)')
    expect(markdown).toContain('left \\| right')
    expect(markdown).not.toMatch(/!\[|javascript:|<script/i)
  })
})
