export const FABLE_TURN_MAX_PROMPT_CHARACTERS = 16_000
export const FABLE_TURN_MAX_OUTPUT_CHARACTERS = 8_000

export type FableTurnTrigger = {
  readonly enabled: boolean
  readonly triggerId: string
  readonly bodyOfWorkId: string
  readonly prompt: string
  readonly startedAt: string
}

export type FableTurnLimits = {
  readonly maxTurns: 1
  readonly maxOutputCharacters: typeof FABLE_TURN_MAX_OUTPUT_CHARACTERS
  readonly readOnly: true
}

export type FableTurnExecution = {
  readonly output: string
  readonly turns: number
  readonly filesChanged: number
  readonly completedAt: string
}

/** A trusted runtime port that maps these limits to harness-enforced restrictions. */
export type FableTurnExecutor = (
  prompt: string,
  limits: FableTurnLimits,
) => Promise<FableTurnExecution>

/** Atomically persists a claim; `false` means this body of work was already claimed. */
export type FableTurnReservation = (
  bodyOfWorkId: string,
  triggerId: string,
) => Promise<boolean>

export type FableTurnRecord = {
  readonly kind: 'fable.turn'
  readonly bodyOfWorkId: string
  readonly triggerId: string
  readonly startedAt: string
  readonly completedAt: string
  readonly prompt: string
  readonly output: string | null
  readonly turns: number
  readonly filesChanged: number
  readonly status: 'recorded' | 'refused'
  readonly reason: FableTurnRefusal | null
}

export type FableTurnRefusal =
  | 'prompt-too-large'
  | 'output-too-large'
  | 'empty-output'
  | 'harness-boundary-violated'

export type FableTurnResult =
  | { readonly kind: 'skipped'; readonly reason: 'disabled' | 'already-reviewed' }
  | { readonly kind: 'refused'; readonly reason: 'prompt-too-large' }
  | { readonly kind: 'recorded'; readonly record: FableTurnRecord }
  | { readonly kind: 'refused'; readonly reason: FableTurnRefusal; readonly record: FableTurnRecord }

/**
 * Reserve a body's only turn before invoking its read-only harness adapter.
 * The caller's reservation must be atomic and durable; the caller persists the returned record.
 */
export async function runFableTurn(
  trigger: FableTurnTrigger,
  reserve: FableTurnReservation,
  runReadOnlyFableTurn: FableTurnExecutor,
): Promise<FableTurnResult> {
  if (!trigger.enabled) return { kind: 'skipped', reason: 'disabled' }
  if (trigger.prompt.length > FABLE_TURN_MAX_PROMPT_CHARACTERS) {
    return { kind: 'refused', reason: 'prompt-too-large' }
  }
  if (!(await reserve(trigger.bodyOfWorkId, trigger.triggerId))) {
    return { kind: 'skipped', reason: 'already-reviewed' }
  }

  const execution = await runReadOnlyFableTurn(trigger.prompt, {
    maxTurns: 1,
    maxOutputCharacters: FABLE_TURN_MAX_OUTPUT_CHARACTERS,
    readOnly: true,
  })
  return resultFor(trigger, execution)
}

function resultFor(trigger: FableTurnTrigger, execution: FableTurnExecution): FableTurnResult {
  const output = execution.output.length > FABLE_TURN_MAX_OUTPUT_CHARACTERS ? null : execution.output
  const reason = refusalFor(execution, output)
  const record: FableTurnRecord = {
    kind: 'fable.turn',
    bodyOfWorkId: trigger.bodyOfWorkId,
    triggerId: trigger.triggerId,
    startedAt: trigger.startedAt,
    completedAt: execution.completedAt,
    prompt: trigger.prompt,
    output,
    turns: execution.turns,
    filesChanged: execution.filesChanged,
    status: reason === null ? 'recorded' : 'refused',
    reason,
  }
  return reason === null ? { kind: 'recorded', record } : { kind: 'refused', reason, record }
}

function refusalFor(execution: FableTurnExecution, output: string | null): FableTurnRefusal | null {
  if (execution.turns !== 1 || execution.filesChanged !== 0) return 'harness-boundary-violated'
  if (output === null) return 'output-too-large'
  if (output.trim().length === 0) return 'empty-output'
  return null
}
