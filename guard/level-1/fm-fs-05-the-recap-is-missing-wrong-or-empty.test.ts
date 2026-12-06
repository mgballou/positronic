/**
 * **FM-FS-05: the recap is missing, wrong or empty.**
 *
 * 18 September: "Codex ran tasks last night, recap says otherwise." 19
 * September: 46 Codex rows hidden. The rules: `build-recap` retries a busy
 * pane and names the loss when it gives up, and the recap counts every
 * owed row from one list, so its count and its names cannot disagree.
 */

import { describe, expect, it } from 'vitest'

import { decide } from '../../packages/deciding/src/decide.js'
import { EMPTY_RUN_STATE } from '../../packages/deciding/src/event.js'
import type { Event, RunSeed, RunState } from '../../packages/deciding/src/event.js'
import {
  absPath,
  agentName,
  costPerPoint,
  eventId,
  instant,
  laneId,
  mins,
  percent,
  runId,
  taskId,
  url,
  zone,
} from '../../packages/deciding/src/primitives.js'
import type { Instant } from '../../packages/deciding/src/primitives.js'
import {
  finishedLine,
  recapDataFor,
  recapFactsFor,
  validateRecap,
} from '../../packages/deciding/src/recap.js'
import type { RecapData } from '../../packages/deciding/src/recap.js'
import { reduce } from '../../packages/deciding/src/reduce.js'
import { checkProducedOutput } from '../../packages/records/src/produced.js'
import { SentinelSchema } from '../../packages/records/src/schema.js'
import type { Sentinel } from '../../packages/records/src/schema.js'

const NOW: Instant = instant(Date.UTC(2026, 8, 18, 3, 50))

const SEED: RunSeed = {
  zone: zone('UTC'),
  rate: costPerPoint(0.5),
  ceiling: percent(85),
  deadline: instant(NOW + mins(120)),
  concurrency: 3,
  idleSpan: mins(20),
  recapWait: mins(10),
  refill: false,
}

const BUSY = 'the assistant was busy, and this one waits for it'

const reporting = (over: Partial<RunState> = {}): RunState => ({
  ...EMPTY_RUN_STATE(SEED),
  runId: runId('2026-09-18-midnight'),
  lane: laneId('midnight'),
  title: 'midnight',
  phase: 'reporting',
  ...over,
})

describe('FM-FS-05: a recap is always asked for, and its loss is named', () => {
  it('publishes and asks for the recap on entering reporting', () => {
    const out = decide(reporting({ recap: null }), NOW)
    expect(out.commands).toContainEqual({ kind: 'publish', recap: 'midnight' })
    expect(out.commands).toContainEqual({ kind: 'wake', prompt: 'build-recap' })
  })

  const busy = reporting({
    recap: { kind: 'midnight', at: NOW, delivered: false, answered: false },
    asked: { 'build-recap': { since: NOW, asks: 3, landed: 0 } },
    undelivered: [{ prompt: 'build-recap', to: agentName('assistant'), why: BUSY, at: NOW }],
  })

  it('asks again past the ordinary resend cap while the pane is busy', () => {
    const out = decide(busy, instant(NOW + mins(3)))
    expect(out.phase).toBe('reporting')
    expect(out.commands).toContainEqual({ kind: 'wake', prompt: 'build-recap' })
  })

  it('ends with a `recap.undelivered` naming the loss, never in silence', () => {
    const out = decide(busy, instant(NOW + mins(10)))
    expect(out.phase).toBe('idle')
    expect(out.events).toContainEqual(
      expect.objectContaining({ kind: 'recap.undelivered', recap: 'midnight', lastReason: BUSY }),
    )
  })
})

describe('FM-FS-05: the recap counts every owed row', () => {
  const landed = (id: string) => ({ task: taskId(id), outcome: 'done', next: null, seenAt: NOW })
  const night: RunState = {
    ...reporting(),
    owed: ['ran', 'crashed', 'never-ran', 'codex-ran'].map(taskId),
    started: ['ran', 'crashed'].map(taskId),
    sentinels: [landed('ran'), landed('codex-ran')] as never,
    abandoned: [{ task: taskId('crashed'), at: NOW, why: 'agent-crashed' }],
  }

  it('sorts each owed row into exactly one of landed, dropped and never started', () => {
    const facts = recapFactsFor(night)
    expect(facts.expected.map(String)).toEqual(['ran', 'crashed', 'never-ran', 'codex-ran'])
    expect(facts.present.map((p) => String(p.task))).toEqual(['ran', 'codex-ran'])
    expect(facts.dropped.map((d) => String(d.task))).toEqual(['crashed'])
    expect(facts.unstarted.map(String)).toEqual(['never-ran'])
    expect(facts.complete).toBe(false)
  })

  it('counts a row that finished outside this run rather than hide it', () => {
    const line = finishedLine(recapFactsFor(night))
    expect(line).toContain('2 of 4 tasks wrote a sentinel')
    expect(line).toContain('codex-ran — finished outside this run')
  })

  it('refuses a recap whose counts or completion disagree with its lists', () => {
    const built: RecapData = recapDataFor(night)
    expect(validateRecap(built)).toEqual([])
    expect(validateRecap({ ...built, counts: { ...built.counts, finished: 9 } })).toHaveLength(1)
    expect(validateRecap({ ...built, facts: { ...built.facts, complete: true } })).toContainEqual(
      expect.objectContaining({ kind: 'facts-disagree', field: 'complete' }),
    )
  })
})

/**
 * **The declared items and the recap rebuilt from the log.**
 *
 * A sentinel that declares a produced item the row never wrote is a row that
 * over-reported, and the recap must carry every declared item as one link so a
 * reader can reach it. Both are seams from earlier work, inside this guard's
 * stack.
 */
describe('FM-FS-05: the recap carries each declared item and rebuilds from the log', () => {
  /** The row wrote `out/run.mp4`; its sentinel also declares a report that never landed. */
  const declared: Sentinel = SentinelSchema.parse({
    task: 'build-site',
    finished_at: '2026-09-18T03:50:00+00:00',
    elapsed_minutes: 12,
    status: 'done',
    outcome: 'Built the site',
    next: null,
    produced: [
      { kind: 'film', title: 'Verification run', path: 'out/run.mp4', lead: 'Passed' },
      {
        kind: 'report',
        title: 'Run report',
        path: 'out/report.md',
        url: 'https://example.test/reports/run',
      },
    ],
    checks: [],
  })

  const seen = (id: string): Event => ({
    id: eventId(id),
    at: NOW,
    kind: 'sentinel.seen',
    task: taskId(declared.task),
    seenAt: NOW,
    outcome: declared.outcome,
    next: declared.next,
    produced: declared.produced,
  })

  it('fails a row whose declared produced item is missing, and links each declared item', () => {
    expect(checkProducedOutput(['out/run.mp4'], declared)).toEqual([
      { kind: 'missing-output', path: 'out/report.md' },
    ])

    const built = recapDataFor(reduce(EMPTY_RUN_STATE(SEED), seen('sentinel-build-site')))
    expect(built.artifactLinks?.map((link) => [link.task, link.kind, link.path])).toEqual([
      ['build-site', 'film', 'out/run.mp4'],
      ['build-site', 'report', 'out/report.md'],
    ])
  })

  it('rebuilds the recap from the run log', () => {
    const first = recapDataFor(reduce(EMPTY_RUN_STATE(SEED), seen('sentinel-build-site')))
    // The restarted reader replays the durable log from the beginning; a second
    // sighting of the same sentinel is not a second finish.
    const replayed = recapDataFor(
      reduce(
        reduce(EMPTY_RUN_STATE(SEED), seen('sentinel-build-site')),
        seen('sentinel-build-site-again'),
      ),
    )
    expect(replayed).toEqual(first)
  })

  it('rejects a published recap that differs from the rebuilt recap', () => {
    const rebuilt = {
      ...EMPTY_RUN_STATE(SEED),
      recap: {
        kind: 'midnight',
        at: NOW,
        localPath: absPath('/reports/rebuilt.json'),
        delivered: false,
        answered: false,
      },
    }
    const published = reduce(rebuilt, {
      id: eventId('published-different-recap'),
      at: NOW,
      origin: { kind: 'human', via: 'cli' },
      causedBy: null,
      kind: 'recap.published',
      recap: 'another-run',
      receipt: {
        kind: 'published',
        localPath: absPath('/reports/rebuilt.json'),
        url: url('https://example.test/recap'),
        at: NOW,
      },
    })

    expect(published.recap).toEqual(rebuilt.recap)
  })
})
