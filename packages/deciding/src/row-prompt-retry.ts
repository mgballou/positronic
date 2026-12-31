import type { GroundClock } from './max-life.js'
import { activeTimeSince } from './max-life.js'
import { mins } from './primitives.js'
import type { Duration, Instant, TaskId } from './primitives.js'

const GAPS = [mins(1), mins(2)]
const ATTEMPTS = GAPS.length + 1

export type RowPrompt = 'quiet-task' | 'continue-after-limit'
export type RowPromptRetry = {
  readonly task: TaskId
  readonly prompt: RowPrompt
  readonly attempts: number
  readonly lastAt: Instant
  readonly reportedAt: Instant | null
}

export const isRowPrompt = (prompt: string): prompt is RowPrompt =>
  prompt === 'quiet-task' || prompt === 'continue-after-limit'

export const exhaustedRowPrompt = (retry: RowPromptRetry): boolean => retry.attempts >= ATTEMPTS

export function rowPromptDue(retry: RowPromptRetry, run: GroundClock, now: Instant): boolean {
  const gap = GAPS[retry.attempts - 1]
  return gap !== undefined && activeTimeSince(retry.lastAt, run, now) >= gap
}

export const rowPromptInspectionOver = (retry: RowPromptRetry, run: GroundClock & { readonly idleSpan: Duration }, now: Instant): boolean =>
  retry.reportedAt !== null && activeTimeSince(retry.reportedAt, run, now) >= run.idleSpan

