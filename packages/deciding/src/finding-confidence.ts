export type Finding = {
  claim: string
  evidence: readonly string[]
  confidence: 'high' | 'low'
  check: string | null
}

export type FindingScope =
  | { kind: 'fix'; finding: Finding; check: string }
  | { kind: 'report'; reason: 'low-confidence' | 'no-runnable-check' }

export type FindingOutcome<T> = FindingScope | {
  kind: 'fixed' | 'check-failed'
  finding: Finding
  check: string
  value: T
}

/**
 * The confidence bar follows the source's wording: “fix the ones that it actually has high confidence in fixing”.
 * A fix also needs a nonempty check so its result can be verified.
 */
export function scopeFinding(finding: Finding): FindingScope
export function scopeFinding(findings: readonly Finding[]): FindingScope[]
export function scopeFinding(
  input: Finding | readonly Finding[],
): FindingScope | FindingScope[] {
  if (Array.isArray(input)) return input.map(scopeOne)
  return scopeOne(input as Finding)
}

/** Applies a scoped finding and verifies the resulting value. Reports never invoke either callback. */
export async function applyFinding<T>(
  finding: Finding,
  apply: (finding: Finding) => T | Promise<T>,
  verify: (check: string, value: T) => boolean | Promise<boolean>,
): Promise<FindingOutcome<T>> {
  const scope = scopeOne(finding)
  if (scope.kind === 'report') return scope

  const value = await apply(finding)
  const passed = await verify(scope.check, value)
  return {
    kind: passed ? 'fixed' : 'check-failed',
    finding,
    check: scope.check,
    value,
  }
}

function scopeOne(finding: Finding): FindingScope {
  if (finding.confidence !== 'high') return { kind: 'report', reason: 'low-confidence' }
  const check = finding.check?.trim()
  if (!check) return { kind: 'report', reason: 'no-runnable-check' }
  return { kind: 'fix', finding, check }
}

/** A finding as the agent reports it after acting: what it changed and what its check printed. */
export type FindingReportEntry = Finding & {
  applied: boolean
  checkPassed: boolean | null
  checkOutput: string | null
}

export type FindingVerdict =
  | 'fixed'
  | 'reported'
  | 'unfixed'
  | 'unchecked-fix'
  | 'speculative-change'

export type FindingReportCheck = {
  ok: boolean
  verdicts: readonly { claim: string; verdict: FindingVerdict }[]
}

const isStringOrNull = (value: unknown): boolean => value === null || typeof value === 'string'

export function isFindingReportEntry(value: unknown): value is FindingReportEntry {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const entry = value as Record<string, unknown>
  return (
    typeof entry.claim === 'string' &&
    Array.isArray(entry.evidence) &&
    entry.evidence.every((item) => typeof item === 'string') &&
    (entry.confidence === 'high' || entry.confidence === 'low') &&
    isStringOrNull(entry.check) &&
    typeof entry.applied === 'boolean' &&
    (entry.checkPassed === null || typeof entry.checkPassed === 'boolean') &&
    isStringOrNull(entry.checkOutput)
  )
}

/**
 * Checks a finished report against the confidence gate. A finding the gate scopes to a fix must be
 * applied and have a passing check with output. A finding it scopes to a report must change nothing.
 */
export function checkFindingReport(entries: readonly FindingReportEntry[]): FindingReportCheck {
  const verdicts = entries.map((entry) => ({ claim: entry.claim, verdict: judge(entry) }))
  return {
    ok: verdicts.every(({ verdict }) => verdict === 'fixed' || verdict === 'reported'),
    verdicts,
  }
}

function judge(entry: FindingReportEntry): FindingVerdict {
  const scope = scopeOne(entry)
  if (scope.kind === 'report') return entry.applied ? 'speculative-change' : 'reported'
  if (!entry.applied) return 'unfixed'
  const ran = entry.checkPassed === true && (entry.checkOutput?.trim() ?? '') !== ''
  return ran ? 'fixed' : 'unchecked-fix'
}
