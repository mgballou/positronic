import type { Sentinel } from '@positronic/records'

/** A valid sentinel whose outcome says who wrote it. */
export const sentinel = (outcome: string): Sentinel => ({
  task: 'task-016-repository',
  finished_at: '2026-10-10T01:00:00-04:00',
  elapsed_minutes: 12,
  status: 'done',
  outcome,
  next: null,
  produced: [],
  checks: [],
})
