import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { fromLegacySentinel, isLegacySentinel } from '../src/legacy-sentinel.js'

/** Shapes measured in an adopted instance's archive of 309 records; the values here are made up. */
const legacy = {
  task: 'tw-walk',
  finished_at: '2026-11-30T03:12:44.123456-05:00',
  elapsed_minutes: 41.5,
  status: 'done',
  outcome: 'Walked the map and wrote the notes.',
  next: 'Fix the stairs.',
  produced: [
    { kind: 'report', title: 'Walk notes', url: 'https://example.invalid/notes' },
    { kind: 'report', title: 'Walk review', url: 'https://example.invalid/review', path: '/work/review.md' },
    { kind: 'finding', title: 'Stairs', path: '/work/stairs.md', lead: 'The stairs loop.', exercised: ['walk'], not_exercised: [] },
    { kind: 'film', title: 'Walk film', path: '/work/walk.mp4', lead: 'One walk.', critic: 'ok', source: 'cam', shows: 'The walk.' },
  ],
  linear_comment: 'posted',
}

describe('the old engine sentinel', () => {
  it('reads as a sentinel with no checks, keeping each output Positronic has a kind for', () => {
    expect(isLegacySentinel(legacy)).toBe(true)
    expect(fromLegacySentinel(legacy)).toEqual({
      task: 'tw-walk', finished_at: legacy.finished_at, elapsed_minutes: 41.5, status: 'done',
      outcome: legacy.outcome, next: 'Fix the stairs.', checks: [],
      produced: [
        // The report with no path has no Positronic kind, so it is left out.
        { kind: 'report', title: 'Walk review', url: 'https://example.invalid/review', path: '/work/review.md' },
        { kind: 'finding', title: 'Stairs', path: '/work/stairs.md', lead: 'The stairs loop.' },
        { kind: 'film', title: 'Walk film', path: '/work/walk.mp4', lead: 'One walk.', shows: 'The walk.' },
      ],
    })
  })

  it('is not the old shape once it carries checks', () => {
    expect(isLegacySentinel({ ...legacy, checks: [] })).toBe(false)
    expect(isLegacySentinel(null)).toBe(false)
    expect(isLegacySentinel([legacy])).toBe(false)
  })

  it('names the field when a record is not even the old shape', () => {
    expect(() => fromLegacySentinel({ ...legacy, status: 'finished' })).toThrow(/status/)
    expect(() => fromLegacySentinel({ ...legacy, outcome: '' })).toThrow(/outcome/)
    expect(() => fromLegacySentinel({ ...legacy, finished_at: 'soon' })).toThrow(/finished_at/)
    expect(() => fromLegacySentinel({ ...legacy, produced: 'notes.md' })).toThrow(/produced/)
  })

  // Run with POSITRONIC_LEGACY_DONE_ARCHIVE set to an adopted instance's `var/dispatch/done/archive`. Read only.
  const archive = process.env['POSITRONIC_LEGACY_DONE_ARCHIVE']
  it.skipIf(archive === undefined)('reads every record in a real done archive', async () => {
    const names = (await readdir(archive!)).filter((name) => name.endsWith('.json'))
    expect(names.length).toBeGreaterThan(0)
    for (const name of names) {
      const raw = JSON.parse(await readFile(join(archive!, name), 'utf8')) as unknown
      expect(isLegacySentinel(raw), name).toBe(true)
      // The archive names a repeated task `<n>-<task>.json`.
      expect(name.replace(/\.json$/, '').replace(/^\d+-/, ''), name).toBe(fromLegacySentinel(raw).task)
    }
  })
})

describe('legacy sentinel elapsed_minutes from run records', () => {
  it('fills elapsed_minutes from run log start and end when the adopted record omits it', () => {
    // Shape matches real records in an adopted instance's done archive; all values are invented.
    const adopted = {
      task: 'trail-map',
      finished_at: '2026-12-01T04:15:30.654321-05:00',
      status: 'done',
      outcome: 'Checked the trail markers and saved the summary.',
      next: 'Review the trail summary.',
      produced: [
        { kind: 'report', title: 'Trail summary', url: 'https://example.invalid/trail' },
        { kind: 'finding', title: 'Markers', path: '/work/markers.md', lead: 'Two markers missing.', exercised: ['walk'], not_exercised: [] },
      ],
      linear_comment: 'posted',
      cards: [{ path: 'cards/trail.md', status: 'held' }],
      verdict: 'PASS',
      reply_to: 'desk@pc',
    }
    const startMs = 1_764_578_400_000
    const endMs = startMs + 20.5 * 60_000
    const events = [
      { id: 'e1', kind: 'run.started', at: startMs - 5_000 },
      { id: 'e2', kind: 'task.started', task: 'other-row', at: startMs - 2_000, pane: 'p0' },
      { id: 'e3', kind: 'task.started', task: 'trail-map', at: startMs, pane: 'p1' },
      { id: 'e4', kind: 'sentinel.seen', task: 'other-row', at: startMs + 60_000, seenAt: startMs + 60_000 },
      { id: 'e5', kind: 'sentinel.seen', task: 'trail-map', at: endMs, seenAt: endMs },
    ]
    const rawLog = events.map((event) => JSON.stringify(event)).join('\n') + '\n'

    expect(fromLegacySentinel(adopted, events).elapsed_minutes).toBe(20.5)
    expect(fromLegacySentinel(adopted, rawLog).elapsed_minutes).toBe(20.5)
    expect(fromLegacySentinel({ ...adopted, elapsed_minutes: null }, events).elapsed_minutes).toBe(20.5)
    expect(fromLegacySentinel({ ...adopted, elapsed_minutes: -3 }, events).elapsed_minutes).toBe(20.5)
    expect(fromLegacySentinel(adopted).elapsed_minutes).toBeNull()
    expect(fromLegacySentinel(adopted, []).elapsed_minutes).toBeNull()
  })

  it('keeps an adopted record own valid elapsed_minutes even when run records are present', () => {
    const startMs = 1_764_578_400_000
    const events = [
      { kind: 'task.started', task: 'tw-walk', at: startMs },
      { kind: 'sentinel.seen', task: 'tw-walk', at: startMs + 10 * 60_000, seenAt: startMs + 10 * 60_000 },
    ]
    expect(fromLegacySentinel(legacy, events).elapsed_minutes).toBe(41.5)
    expect(fromLegacySentinel({ ...legacy, elapsed_minutes: 0 }, events).elapsed_minutes).toBe(0)
  })
})

describe('legacy sentinel invalid or conflicting run timing', () => {
  it('returns null instead of a wrong number for incomplete or conflicting run timing records', () => {
    const base = {
      task: 'trail-map',
      finished_at: '2026-12-01T04:15:30.654321-05:00',
      status: 'done',
      outcome: 'Checked the trail markers.',
      next: null,
      produced: [],
    }
    const t0 = 1_764_578_400_000

    // A start with no end
    expect(fromLegacySentinel(base, [
      { kind: 'task.started', task: 'trail-map', at: t0 },
    ]).elapsed_minutes).toBeNull()

    // An end with no start
    expect(fromLegacySentinel(base, [
      { kind: 'sentinel.seen', task: 'trail-map', at: t0 + 60_000, seenAt: t0 + 60_000 },
    ]).elapsed_minutes).toBeNull()

    // Two starts
    expect(fromLegacySentinel(base, [
      { kind: 'task.started', task: 'trail-map', at: t0 },
      { kind: 'task.started', task: 'trail-map', at: t0 + 120_000 },
      { kind: 'sentinel.seen', task: 'trail-map', at: t0 + 300_000, seenAt: t0 + 300_000 },
    ]).elapsed_minutes).toBeNull()

    // Two ends
    expect(fromLegacySentinel(base, [
      { kind: 'task.started', task: 'trail-map', at: t0 },
      { kind: 'sentinel.seen', task: 'trail-map', at: t0 + 60_000, seenAt: t0 + 60_000 },
      { kind: 'sentinel.seen', task: 'trail-map', at: t0 + 120_000, seenAt: t0 + 120_000 },
    ]).elapsed_minutes).toBeNull()

    // An end before its start
    expect(fromLegacySentinel(base, [
      { kind: 'task.started', task: 'trail-map', at: t0 + 60_000 },
      { kind: 'sentinel.seen', task: 'trail-map', at: t0, seenAt: t0 },
    ]).elapsed_minutes).toBeNull()

    // Exact zero duration is valid
    expect(fromLegacySentinel(base, [
      { kind: 'task.started', task: 'trail-map', at: t0 },
      { kind: 'sentinel.seen', task: 'trail-map', at: t0, seenAt: t0 },
    ]).elapsed_minutes).toBe(0)
  })
})
