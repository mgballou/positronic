export interface GoalBrief {
  readonly goal: string
  readonly intendedResult: string
  readonly check: string
}

export type GoalBriefReadResult =
  | { readonly ok: true } & GoalBrief
  | { readonly ok: false; readonly missing: readonly ('goal' | 'intended result' | 'check')[] }

export interface PrescribedStep {
  readonly number: number
  readonly text: string
}

export interface GoalReport {
  readonly goal: string
  readonly intendedResult: string
  readonly resultReached: boolean
  readonly check: string
  readonly checkOutput: string
}

export type GoalReportIssue = 'goal' | 'intendedResult' | 'resultReached' | 'check' | 'checkOutput'

export interface GoalReportCheck {
  readonly ok: boolean
  readonly issues: readonly GoalReportIssue[]
}

export const isGoalReport = (value: unknown): value is GoalReport => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const report = value as Record<string, unknown>
  return (
    typeof report.goal === 'string' &&
    typeof report.intendedResult === 'string' &&
    typeof report.resultReached === 'boolean' &&
    typeof report.check === 'string' &&
    typeof report.checkOutput === 'string'
  )
}

const HEADINGS = /^\s*#{1,6}\s+(.+?)\s*#*\s*$/
const GOAL_VERBS = /^(?:add|build|change|create|define|delete|detect|document|ensure|explain|fix|implement|improve|make|move|parse|produce|refuse|remove|replace|return|review|support|update|write)\b/i
const CHECK_COMMAND = /^[\w./-]+(?:\s+[^\n]+)?$/
const HOW_STEP = /^(?:then|first|next|after(?:wards)?|run|use|open|inspect|read|edit|modify|invoke|execute|call|start|follow|by)\b/i

const section = (brief: string, names: readonly string[]): string | undefined => {
  const lines = brief.split('\n')
  const start = lines.findIndex((line) => {
    const heading = line.match(HEADINGS)?.[1]?.trim().replace(/\s+#*$/, '').toLowerCase()
    return heading !== undefined && names.includes(heading)
  })
  if (start < 0) return undefined

  const body: string[] = []
  for (const line of lines.slice(start + 1)) {
    if (HEADINGS.test(line)) break
    body.push(line)
  }
  const value = body.join('\n').trim()
  return value || undefined
}

const firstGoalSentence = (brief: string): string | undefined => {
  const opening = brief
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.length > 0 && !HEADINGS.test(line))
    ?.replace(/^[-*]\s+/, '')
  if (!opening || !GOAL_VERBS.test(opening)) return undefined
  return opening.split(/[.!?](?:\s|$)/, 1)[0]?.trim()
}

const engineReadableCheck = (brief: string): string | undefined => {
  const lines = brief.split('\n')
  const heading = lines.findIndex((line) => {
    const title = line.match(HEADINGS)?.[1]?.trim().replace(/\s+#*$/, '').toLowerCase()
    return title === 'check'
  })
  if (heading < 0) return undefined

  const remainder = lines.slice(heading + 1).join('\n')
  const block = remainder.match(/```(?:sh|bash|shell)?\s*\n([^`]+)\n```/i)
  const command = block?.[1]?.trim()
  return command && !command.includes('\n') && CHECK_COMMAND.test(command) ? command : undefined
}

export const readGoal = (brief: string): GoalBriefReadResult => {
  const goal = section(brief, ['goal']) ?? firstGoalSentence(brief)
  const intendedResult = section(brief, ['intended result', 'result'])
  const check = engineReadableCheck(brief)
  const missing: ('goal' | 'intended result' | 'check')[] = []
  if (!goal) missing.push('goal')
  if (!intendedResult) missing.push('intended result')
  if (!check) missing.push('check')

  if (missing.length > 0) return { ok: false, missing }
  return { ok: true, goal: goal ?? '', intendedResult: intendedResult ?? '', check: check ?? '' }
}

export const prescribedSteps = (brief: string): readonly PrescribedStep[] =>
  brief.split('\n').flatMap((line) => {
    const match = line.match(/^\s*(\d+)\.\s+(.+?)\s*$/)
    const number = Number(match?.[1])
    const text = match?.[2]
    return text && HOW_STEP.test(text) ? [{ number, text }] : []
  })

export const checkReport = (brief: GoalBrief, report: GoalReport): GoalReportCheck => {
  const issues: GoalReportIssue[] = []
  if (report.goal.trim() !== brief.goal.trim()) issues.push('goal')
  if (report.intendedResult.trim() !== brief.intendedResult.trim()) issues.push('intendedResult')
  if (!report.resultReached) issues.push('resultReached')
  if (report.check.trim() !== brief.check.trim()) issues.push('check')
  if (!report.checkOutput.trim()) issues.push('checkOutput')
  return { ok: issues.length === 0, issues }
}
