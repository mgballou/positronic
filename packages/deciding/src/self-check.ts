import { checkReport, isGoalReport, readGoal } from './goal-brief.js'
import type { GoalReport, GoalReportIssue } from './goal-brief.js'

export type SelfCheckVerdict = 'answered' | 'wrong-goal' | 'malformed' | 'missing' | 'no-goal'
export type SelfCheckIssue = GoalReportIssue | 'report' | 'intended result' | 'check'

export interface SelfCheckInput {
  readonly task: string
  readonly brief: string
  readonly report: string | undefined
}

export interface SelfCheckRecord {
  readonly task: string
  readonly goal: string | undefined
  readonly intendedResult: string | undefined
  readonly check: string | undefined
  readonly report: GoalReport | undefined
  readonly verdict: SelfCheckVerdict
  readonly issues: readonly SelfCheckIssue[]
}

export const collectSelfCheck = ({ task, brief, report: reportText }: SelfCheckInput): SelfCheckRecord => {
  const goal = readGoal(brief)
  const identity = goal.ok
    ? { goal: goal.goal, intendedResult: goal.intendedResult, check: goal.check }
    : { goal: undefined, intendedResult: undefined, check: undefined }
  if (!goal.ok) return { task, ...identity, report: undefined, verdict: 'no-goal', issues: goal.missing }
  if (reportText === undefined) return { task, ...identity, report: undefined, verdict: 'missing', issues: ['report'] }

  let report: unknown
  try {
    report = JSON.parse(reportText) as unknown
  } catch {
    return { task, ...identity, report: undefined, verdict: 'malformed', issues: ['report'] }
  }
  if (!isGoalReport(report)) return { task, ...identity, report: undefined, verdict: 'malformed', issues: ['report'] }

  const checked = checkReport(goal, report)
  if (checked.issues.includes('goal')) {
    return { task, ...identity, report, verdict: 'wrong-goal', issues: checked.issues }
  }
  return { task, ...identity, report, verdict: checked.ok ? 'answered' : 'malformed', issues: checked.issues }
}
