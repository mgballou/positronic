/**
 * **Which agent does what.** An instance has six roles: the desk (its chat
 * agent), a planner, the runner, a builder, a reviewer and a desk subagent. The
 * whole contract ships as the `roles-<instance>` skill. This module holds its
 * rendering and the few lines each role is given when it starts, so no agent
 * has to find the skill before it knows its bounds.
 */

import { namesFor } from './names.js'

export type RoleValues = {
  readonly name: string
  readonly session: string
  readonly folder: string
}

export const rolesSkillName = (name: string): string => `roles-${name}`

const shellWord = (word: string): string => `'${word.replaceAll("'", "'\\''")}'`

/** The release's contract template filled in for one instance. */
export const renderRolesSkill = (template: string, values: RoleValues): string => {
  const slots: Readonly<Record<string, string>> = {
    '@NAME@': values.name,
    '@SESSION@': values.session,
    '@FOLDER@': values.folder,
    '@FOLDER_ARG@': shellWord(values.folder),
    '@RUNNER@': namesFor(values.name).runPane,
  }
  // One pass, so a value that holds a placeholder is not filled in again.
  return template.replace(/@(?:NAME|SESSION|FOLDER|FOLDER_ARG|RUNNER)@/g, (slot) => slots[slot] ?? slot)
}

/** For the chat agent. */
export const deskRoleBounds = (name: string): string =>
  `## Role
You are the desk of ${name}: you decide, and you talk to the person. Filling or refilling a lane queue goes to a planner that you start, never to the runner. Run state (stop, restart, caps, setting a row aside, opening a gate) goes to the runner, \`${namesFor(name).runPane}\`. A subagent of yours answers a read with one conclusion. The whole contract, with each route's command, is the \`${rolesSkillName(name)}\` skill.`

/** For the run pane. */
export const runnerRoleBounds = (name: string): string =>
  `## Role
You are the runner of ${name}. You act on run state only: stop, restart, caps, setting a row aside, opening a gate. You write no code.

Refuse a planning job, whoever sends it: filling, refilling, reordering or rerouting a lane queue, or writing a row or a brief. Planning goes to a planner, which the desk starts. Tell the sender that. When the run itself needs rows, send the desk one \`blocked\` message with the \`${namesFor(name).askingSkillName}\` skill that names the lane and what it is short of. The whole contract is the \`${rolesSkillName(name)}\` skill.`

/** For a queue row's agent and a handoff's, which may build, review or plan. */
export const taskRoleBounds = (name: string): string =>
  `## Role
Your brief makes you one of three: a builder writes code; a reviewer reviews and merges, never its own work; a planner fills a lane queue against the usage pools and the backlog. Where the brief is narrower than the role, follow the brief. Whatever the role, never change run state (stop, restart, caps, setting a row aside, opening a gate): that is the runner's, and you ask for it through the \`${namesFor(name).askingSkillName}\` skill. The whole contract is the \`${rolesSkillName(name)}\` skill.`
