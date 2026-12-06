import { describe, expect, it } from 'vitest'

import { EMPTY_RUN_STATE, eventId, instant, taskId, zone } from '../src/index.js'
import { reduce } from '../src/reduce.js'
import type { Event } from '../src/event.js'
import { costPerPoint, mins, percent } from '../src/primitives.js'
import { recapDataFor } from '../src/recap.js'

const initial = () => EMPTY_RUN_STATE({
  zone: zone('UTC'),
  rate: costPerPoint(0.4),
  ceiling: percent(85),
  deadline: instant(1_800_000_000_000),
  concurrency: 1,
  idleSpan: mins(20),
  refill: false,
  recapWait: mins(1),
})

const observation: Event = {
  id: eventId('sentinel-build-site'),
  at: instant(1_799_999_000_000),
  kind: 'sentinel.seen',
  task: taskId('build-site'),
  seenAt: instant(1_799_999_000_000),
  outcome: 'Built the site',
  next: null,
  produced: [
    { kind: 'film', title: 'Verification run', path: 'out/run.mp4', lead: 'Passed' },
    {
      kind: 'screenshot',
      title: 'Verification screenshot',
      path: 'out/verification.png',
      lead: 'The page rendered',
    },
    {
      kind: 'report',
      title: 'Run report',
      path: 'out/report.md',
      url: 'https://example.test/reports/run',
    },
  ],
}

describe('artifact links survive event replay and restart', () => {
  it('rebuilds each declared item once after replaying the log from the beginning', () => {
    const beforeRestart = reduce(initial(), observation)
    expect(recapDataFor(beforeRestart).artifactLinks).toHaveLength(3)

    // The restarted process rebuilds from the durable sequence. A repeated
    // observation for the same task is ignored by the sentinel fold.
    const replayed = reduce(reduce(initial(), observation), { ...observation, id: eventId('sentinel-build-site-again') })
    const links = recapDataFor(replayed).artifactLinks ?? []

    expect(links).toHaveLength(3)
    expect(links.map((link) => link.href)).toEqual([
      'out/run.mp4',
      'out/verification.png',
      'https://example.test/reports/run',
    ])
    expect(links.map((link) => [link.task, link.kind, link.path])).toEqual([
      ['build-site', 'film', 'out/run.mp4'],
      ['build-site', 'screenshot', 'out/verification.png'],
      ['build-site', 'report', 'out/report.md'],
    ])
    expect(links.map((link) => link.title)).toEqual([
      'Verification run', 'Verification screenshot', 'Run report',
    ])
  })

  it('builds no artifact links for a sentinel with no produced items', () => {
    const withoutArtifacts = { ...observation, produced: [] }
    expect(recapDataFor(reduce(initial(), withoutArtifacts)).artifactLinks ?? []).toEqual([])
  })
})
