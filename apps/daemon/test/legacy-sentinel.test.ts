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
