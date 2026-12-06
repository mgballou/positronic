export interface BriefCheckException {
  readonly kind: 'subject-is-time'
  readonly reason?: string
}

export interface BriefRefusal {
  readonly line: number
  readonly column: number
  readonly term: string
}

export interface BriefCheckResult {
  readonly ok: boolean
  readonly refusals: readonly BriefRefusal[]
  readonly exception?: {
    readonly kind: 'subject-is-time'
    readonly reason: string
  }
}

interface ProhibitedPattern {
  readonly term: string
  readonly pattern: RegExp
  readonly timeTerm?: boolean
}

const PROHIBITED: readonly ProhibitedPattern[] = [
  { term: 'money', pattern: /(?:\$\s*\d+(?:[,.]\d{1,2})?|\b\d+(?:[,.]\d{1,2})?\s+dollars?\b)/i },
  {
    term: 'run-minutes',
    pattern: /(?:\b\d+\s+(?:minutes?|mins?)\b.{0,50}\b(?:run|task|agent)\b|\b(?:run|task|agent)\b.{0,50}\b\d+\s+(?:minutes?|mins?)\b)/i,
    timeTerm: true,
  },
  {
    term: 'run-hours',
    pattern: /(?:\b\d+\s+(?:hours?|hrs?)\b.{0,50}\b(?:run|task|agent)\b|\b(?:run|task|agent)\b.{0,50}\b\d+\s+(?:hours?|hrs?)\b)/i,
    timeTerm: true,
  },
  { term: 'budget', pattern: /\bbudget\b/i },
  { term: 'deadline', pattern: /\bdeadline\b/i, timeTerm: true },
  { term: 'cutoff', pattern: /\bcutoff\b/i, timeTerm: true },
  { term: 'time box', pattern: /\btime[ -]box\b/i, timeTerm: true },
  { term: 'pace', pattern: /\bpace\b/i, timeTerm: true },
  { term: 'monitor', pattern: /\bmonitor(?:ed|ing)?\b/i },
  { term: 'watched', pattern: /\bwatched\b/i },
  { term: 'supervise', pattern: /\bsupervis(?:e|ed|es|ing|ion)\b/i },
  { term: 'idle', pattern: /\bidle\b/i },
  { term: 'retired', pattern: /\bretired\b/i },
  { term: 'abandon', pattern: /\babandon(?:ed|ing|s)?\b/i },
]

const RUN_QUANTITY = /(?:\$\s*\d+(?:[,.]\d{1,2})?|\b\d+\s+(?:minutes?|mins?|hours?|hrs?)\b)/i
const RUN_CONTEXT = /\b(?:budget|run|task|agent)\b/i
const GOAL_VERBS = /^(?:add|build|change|create|define|delete|detect|document|ensure|explain|fix|implement|improve|make|move|parse|produce|refuse|remove|replace|return|review|support|update|write)\b/i

const preserveMask = (text: string, hidden: readonly boolean[]): string =>
  [...text].map((char, index) => (hidden[index] ? (char === '\n' ? '\n' : ' ') : char)).join('')

const hideRange = (hidden: boolean[], start: number, end: number): void => {
  for (let index = start; index < end; index += 1) hidden[index] = true
}

const maskQuotedStrings = (text: string, hidden: boolean[]): void => {
  const quotePairs = new Map([
    ['"', '"'],
    ["'", "'"],
    ['“', '”'],
  ])
  for (let index = 0; index < text.length; index += 1) {
    const closer = quotePairs.get(text[index] ?? '')
    const previous = text[index - 1] ?? ' '
    if (!closer || (text[index] === "'" && /[\p{L}\p{N}]/u.test(previous))) continue
    const end = text.indexOf(closer, index + 1)
    if (end < 0) continue
    hideRange(hidden, index, end + 1)
    index = end
  }
}

const maskCodeAndQuotes = (text: string): string => {
  const hidden = Array.from({ length: text.length }, () => false)
  let offset = 0
  let fence: string | undefined
  for (const line of text.split(/(?<=\n)/)) {
    const fenceMatch = line.match(/^\s*(```+|~~~+)/)
    if (fenceMatch) {
      const mark = fenceMatch[1] ?? ''
      if (!fence) fence = mark[0]
      else if (mark[0] === fence) fence = undefined
      hideRange(hidden, offset, offset + line.length)
    } else if (fence || /^\s*>/.test(line)) {
      hideRange(hidden, offset, offset + line.length)
    } else {
      const codeSpans = /(`+).*?\1/g
      for (const match of line.matchAll(codeSpans)) {
        const start = offset + (match.index ?? 0)
        hideRange(hidden, start, start + match[0].length)
      }
    }
    offset += line.length
  }
  const codeVisible = preserveMask(text, hidden)
  maskQuotedStrings(codeVisible, hidden)
  return preserveMask(text, hidden)
}

const isRunBudgetHeader = (line: string): boolean => {
  const heading = /^\s*#{1,6}\s+/.test(line)
  const boldLead = /^\s*\*\*[^*].*\*\*/.test(line)
  return (heading || boldLead) && RUN_QUANTITY.test(line) && RUN_CONTEXT.test(line)
}

const hasGoal = (text: string): boolean => {
  if (/^\s*#{1,6}\s+goal\s*#*\s*$/im.test(text)) return true
  const firstSentence = text
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.length > 0 && !/^#{1,6}\s/.test(line))
    ?.replace(/^[-*]\s+/, '')
    .split(/[.!?](?:\s|$)/, 1)[0]
    ?.trim()
  return firstSentence !== undefined && GOAL_VERBS.test(firstSentence)
}

const hasEngineReadableCheck = (text: string): boolean => {
  const lines = text.split('\n')
  const checkHeading = lines.findIndex((line) => /^\s*#{1,6}\s+check\s*#*\s*$/i.test(line))
  if (checkHeading < 0) return false
  const remainder = lines.slice(checkHeading + 1).join('\n')
  const match = remainder.match(/```(?:sh|bash|shell)?\s*\n([^`]+)\n```/i)
  if (!match) return false
  const command = (match[1] ?? '').trim()
  return command.length > 0 && !command.includes('\n') && /^[\w./-]+(?:\s+[^\n]+)?$/.test(command)
}

const exceptionReason = (briefCheck?: BriefCheckException): string | undefined => {
  const reason = briefCheck?.reason?.trim()
  return briefCheck?.kind === 'subject-is-time' && reason ? reason : undefined
}

const collectLineRefusals = (
  visibleLine: string,
  lineNumber: number,
  allowTimeTerms: boolean,
): BriefRefusal[] => {
  if (isRunBudgetHeader(visibleLine)) {
    return [{ line: lineNumber, column: 1, term: 'budget header' }]
  }
  return PROHIBITED.flatMap(({ term, pattern, timeTerm }) => {
    if (allowTimeTerms && timeTerm) return []
    const match = pattern.exec(visibleLine)
    return match
      ? [{ line: lineNumber, column: match.index + 1, term }]
      : []
  })
}

export const checkBrief = (
  markdown: string,
  briefCheck?: BriefCheckException,
): BriefCheckResult => {
  const reason = exceptionReason(briefCheck)
  const refusals: BriefRefusal[] = []
  const visible = maskCodeAndQuotes(markdown)
  const visibleLines = visible.split('\n')
  for (const [index, visibleLine] of visibleLines.entries()) {
    refusals.push(...collectLineRefusals(visibleLine, index + 1, reason !== undefined))
  }
  if (briefCheck?.kind === 'subject-is-time' && !reason) {
    refusals.push({ line: 1, column: 1, term: 'subject-is-time reason' })
  }
  if (!hasGoal(visible)) refusals.push({ line: 1, column: 1, term: 'goal' })
  if (!hasEngineReadableCheck(markdown)) {
    refusals.push({ line: 1, column: 1, term: 'engine-readable check' })
  }
  const exception = reason ? { kind: 'subject-is-time' as const, reason } : undefined
  return {
    ok: refusals.length === 0,
    refusals,
    ...(exception ? { exception } : {}),
  }
}

/** An injected adapter for a brief checker, run before a supervised row starts. */
export type BriefChecker = (brief: string) => BriefVerdict

export type BriefVerdict =
  | { readonly kind: 'pass' }
  | { readonly kind: 'refuse'; readonly reason: string }

export type BriefStartDecision =
  | { readonly kind: 'start' }
  | { readonly kind: 'refused'; readonly reason: string }

/** Run the injected brief checker before a row is allowed to start. */
export function briefCheckBeforeStart(brief: string, checker: BriefChecker): BriefStartDecision {
  try {
    const result = checker(brief)
    return result.kind === 'pass'
      ? { kind: 'start' }
      : { kind: 'refused', reason: result.reason }
  } catch (error) {
    return { kind: 'refused', reason: error instanceof Error ? error.message : String(error) }
  }
}
