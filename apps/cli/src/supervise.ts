import { readText } from '@positronic/runtime'
import {
  superviseAutonomy,
} from '@positronic/deciding'
import type { AutonomyLevel, Observation, RecoveryState, StageDecision, StallSignal } from '@positronic/deciding'

export type ReplayOptions = {
  readonly level: AutonomyLevel
  readonly stepUpChain?: readonly string[]
  readonly prepaid?: boolean
  readonly rowDollarCeiling?: number
}

export type ReplayStage = { readonly kind: Exclude<StageDecision['kind'], 'moving'> | 'backstop'; readonly signal: string }
export type ReplayResult = { readonly code: 0 | 1; readonly stdout: string; readonly stages: readonly ReplayStage[] }

/** Run one JSON Observation per line through the same signals, policies and backstops as live supervision. */
export function replaySupervision(source: string, options: ReplayOptions): ReplayResult {
  const observations = parseObservations(source)
  const stages: ReplayStage[] = []
  let state: RecoveryState | undefined
  for (const [index, observation] of observations.entries()) {
    const supervised = superviseAutonomy({
      context: { row: options.level, ...(options.prepaid ? { lane: 'prepaid' as const } : {}) },
      observations: observations.slice(0, index + 1),
      ...(state === undefined ? {} : { state }),
      currentProvider: 'replay',
      ...(options.stepUpChain === undefined ? {} : { stepUpChain: options.stepUpChain.map((model) => ({ model, provider: 'replay' })) }),
      backstop: {
        ...(options.prepaid === undefined ? {} : { prepaid: options.prepaid }),
        ...(observation.spend === undefined ? {} : { spent: observation.spend }),
        ...(options.rowDollarCeiling === undefined ? {} : { rowDollarCeiling: options.rowDollarCeiling }),
      },
    })
    state = supervised.state
    if (supervised.decision.kind === 'moving') continue
    const signal = supervised.decision.kind === 'backstop'
      ? supervised.decision.reasons.join(', ')
      : formatStalls(supervised.stalls)
    stages.push({ kind: supervised.decision.kind, signal })
    if (supervised.decision.kind === 'task.stuck' || supervised.decision.kind === 'backstop') break
  }

  const last = stages.at(-1)
  const stdout = stages.length === 0
    ? 'continuing: no stall signal\n'
    : `${stages.map(({ kind, signal }) => `${kind}: ${signal}`).join('\n')}\n${last?.kind === 'task.stuck' || last?.kind === 'backstop' ? 'stuck\n' : 'continuing\n'}`
  return { code: last?.kind === 'task.stuck' || last?.kind === 'backstop' ? 1 : 0, stdout, stages }
}

export async function supervise(args: readonly string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const pathIndex = args.indexOf('--replay')
    const levelIndex = args.indexOf('--level')
    const path = args[pathIndex + 1]
    const level = args[levelIndex + 1]
    if (pathIndex < 0 || !path || levelIndex < 0 || !isLevel(level) || args.length !== 4) {
      throw new Error('usage: positronic supervise --replay <observations.jsonl> --level careful|normal|deep')
    }
    const source = await readText(path)
    if (source === null) throw new Error(`cannot read replay file: ${path}`)
    const result = replaySupervision(source, { level })
    return { ...result, stderr: '' }
  } catch (error) {
    return { code: 1, stdout: '', stderr: `${String(error)}\n` }
  }
}

function parseObservations(source: string): Observation[] {
  const observations: Observation[] = []
  for (const [index, line] of source.split(/\r?\n/).entries()) {
    if (line.trim() === '') continue
    let value: unknown
    try { value = JSON.parse(line) } catch { throw new Error(`malformed observation at line ${index + 1}`) }
    if (!isObservation(value)) throw new Error(`invalid observation at line ${index + 1}`)
    observations.push(value)
  }
  return observations
}

function isObservation(value: unknown): value is Observation {
  if (typeof value !== 'object' || value === null) return false
  const row = value as Record<string, unknown>
  return Number.isFinite(row.toolCalls) && Array.isArray(row.actions) && row.actions.every((item) => typeof item === 'string') &&
    Array.isArray(row.errors) && row.errors.every((item) => typeof item === 'string') &&
    Array.isArray(row.commits) && row.commits.every((item) => typeof item === 'string') &&
    Array.isArray(row.diff) && Array.isArray(row.outputs) && row.outputs.every((item) => typeof item === 'string')
}

function formatStalls(stalls: readonly StallSignal[]): string {
  return stalls.map(({ kind, evidence }) => `${kind} (${evidence})`).join('; ') || 'stuck signal'
}

function isLevel(level: string | undefined): level is AutonomyLevel {
  return level === 'careful' || level === 'normal' || level === 'deep'
}
