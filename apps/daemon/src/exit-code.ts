import type { Event, PromptKind, RunOutcome } from '../../../packages/deciding/src/index.js'
import { LANE_WAKE_KINDS } from '../../../packages/deciding/src/lane-wake.js'

export const exitCode = {
  finished: 0,
  refused: 1,
  badArguments: 2,
  killed: 3,
  unfinished: 4,
  idle: 5,
  fault: 6,
} as const

export type ExitCode = typeof exitCode[keyof typeof exitCode]

type Entry =
  | { readonly kind: 'run.ended'; readonly outcome: RunOutcome }
  | { readonly kind: 'prompt.sent'; readonly prompt: PromptKind }
  | { readonly kind: Exclude<Event['kind'], 'run.ended' | 'prompt.sent'> }

export function currentEnd(events: readonly Entry[]): number {
  const last = events.findLastIndex(event => event.kind === 'run.ended')
  return last > events.findLastIndex(event => event.kind === 'run.claimed') ? last : -1
}

/** The log as it stood at shutdown. A later claim can reopen the same log. */
export function runExit(events: readonly Entry[], signal?: string): ExitCode {
  const last = currentEnd(events)
  const end = events[last]
  if (end?.kind !== 'run.ended') {
    return signal === undefined ? exitCode.unfinished : exitCode.killed
  }
  if (signal !== undefined) return exitCode.finished
  if (end.outcome === 'crashed') return exitCode.fault
  if (end.outcome !== 'finished' && end.outcome !== 'deadline-passed' && end.outcome !== 'lane-ended') return exitCode.unfinished

  let worked = false
  for (let i = last - 1; i >= 0; i--) {
    const event = events[i]!
    if (event.kind === 'run.ended') break
    if (event.kind === 'task.abandoned') return exitCode.unfinished
    if (event.kind === 'task.started' || (event.kind === 'prompt.sent' && !LANE_WAKE_KINDS.some(wake => wake === event.prompt))) worked = true
  }
  return worked ? exitCode.finished : exitCode.idle
}
