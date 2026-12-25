import { join } from 'node:path'

import { readGoal } from '../../../packages/deciding/src/goal-brief.js'
import { deskRoleBounds, runnerRoleBounds, taskRoleBounds } from '../../../packages/deciding/src/roles.js'
import type { InstallConfig } from './install-config.js'

/** Who reads the prompt. Only a task agent writes a self-check or findings. */
export type PreambleRecipient = 'task-agent' | 'chat-pane' | 'run-pane'

/** What each reader's goal is and the bounds of its role. Only a task agent is told to build. */
const ROLE: Readonly<Record<PreambleRecipient, { readonly goal: string; readonly bounds: (name: string) => string }>> = {
  'task-agent': { goal: 'Build the requested outcome', bounds: taskRoleBounds },
  'chat-pane': { goal: 'Decide what the instance needs and tell the person', bounds: deskRoleBounds },
  'run-pane': { goal: 'Keep the queued run going', bounds: runnerRoleBounds },
}

export const preamble = (config: InstallConfig, brief?: string, recipient: PreambleRecipient = 'task-agent'): string => {
  const head = `## Goal
${ROLE[recipient].goal} after reading ${join(config.folder, 'CAPABILITIES.md')} and AGENTS.md. Use the declared instance scope for every read.

## Check

\`\`\`sh
positronic brief check <file>
\`\`\`

${ROLE[recipient].bounds(config.name)}
`
  if (recipient !== 'task-agent') return `${head}\n`
  const goal = brief ? readGoal(brief) : undefined
  const selfCheckGoal = goal?.ok
    ? `The brief's intended result is: ${goal.intendedResult}\nUse this exact goal: ${goal.goal}. Run this exact check: ${goal.check}`
    : 'Read the goal from your task brief.'
  return `${head}
## Self-check
${selfCheckGoal} Write \`self-check.json\` with this GoalReport shape:

\`\`\`json
{
  "goal": "the exact goal from your brief",
  "intendedResult": "the exact intended result from your brief",
  "resultReached": true,
  "check": "the exact check from your brief",
  "checkOutput": "the output from running the brief's check"
}
\`\`\`

Run \`positronic brief check --self-check self-check.json <brief>\` to validate it.
Before writing the task sentinel, include a passing self-check in its \`checks\` array. Name that check exactly as the brief words it (the brief's check command) and include the command and relevant output as evidence. If the brief names a \`Full flow: <name>\`, run that flow end to end and include a passing \`full-flow\` check with that exact name and evidence from the run. Record only checks you actually ran.

## Findings
If you find a defect while you work, list it in \`findings.json\`: an array of \`{ "claim", "evidence", "confidence": "high" | "low", "check", "files" }\`, naming \`files\` on each finding for the paths its fix changes. Run \`positronic findings scope findings.json\` and change only what it marks \`fix\`. Report every \`report\` finding without a change. After a fix, add \`applied\`, \`checkPassed\` and \`checkOutput\` to each entry and run \`positronic findings check findings.json\`.
`
}
