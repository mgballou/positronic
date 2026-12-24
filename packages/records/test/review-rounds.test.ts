import { expect, it } from 'vitest'

import { ReviewRoundsSchema, SentinelSchema } from '../src/schema.js'

const sentinel = {
  task: 'review-row', finished_at: '2026-12-01T12:00:00Z', elapsed_minutes: 1, status: 'done', outcome: 'Read it.', next: null, produced: [], checks: [],
}

it('takes a review\'s verdict, and still reads a sentinel with none', () => {
  expect(SentinelSchema.parse({ ...sentinel, verdict: 'changes' }).verdict).toBe('changes')
  expect(SentinelSchema.parse(sentinel).verdict).toBeUndefined()
  expect(SentinelSchema.safeParse({ ...sentinel, verdict: 'maybe' }).success).toBe(false)
})

it('refuses a round record that does not say who left the row', () => {
  const record = {
    pr: 'https://github.com/example-org/positronic/pull/317',
    author: { task: 'code-row', minutes: 120, budget: 1, lock: null, cwd: '/work' },
    rows: [{ task: 'code-row', kind: 'code', after: null, minutes: 5 }],
    stops: [{ by: 'review-row', at: '2026-12-01T12:00:00Z', run: 'run-a', why: 'time', left: null, push: 'Pushed branch topic.' }],
  }
  expect(ReviewRoundsSchema.parse(record)).toEqual(record)
  expect(ReviewRoundsSchema.safeParse({ ...record, stops: [{ ...record.stops[0], left: undefined }] }).success).toBe(false)
})
