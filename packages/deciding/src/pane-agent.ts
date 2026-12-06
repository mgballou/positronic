/**
 * **FM-PM-04: a Claude pane must load with its pool's permission mode,
 * allowlist and trust entry, or not start.**
 *
 * A pool's `agent` (`PoolAgentConfig`) names the mode an unattended Claude
 * pane starts in and the settings file that holds its allowlist. Passing them
 * as flags is not the same as the pane having them: an adapter can drop an
 * argument, the settings file can be gone or hold no allowlist, and a login
 * that never trusted the folder opens on Claude's trust dialog. Each of those
 * is a pane that stops at its first tool call with nobody there to answer.
 *
 * These are the checks, as text in and a reason out, so this package stays
 * pure: the daemon reads the files and the launcher hands over its argv. Every
 * reason names a path and never a file's contents.
 */

import type { PoolAgentConfig } from './config.js'

/** The prefix every pane-agent hold and launch refusal carries. */
export const PANE_AGENT_HOLD = 'pane-agent'

export const isPaneAgentHold = (why: string): boolean => why.startsWith(`${PANE_AGENT_HOLD}:`)

/** Whether the pool names anything a Claude pane must load. */
export const namesPaneAgent = (agent: PoolAgentConfig | undefined): agent is PoolAgentConfig =>
  agent?.permissionMode !== undefined || agent?.settings !== undefined

/** The one value after `flag`, or why the argv does not carry it exactly once. */
const flagWhy = (args: readonly string[], flag: string, wanted: string): string | null => {
  const at = args.flatMap((arg, index) => (arg === flag ? [index] : []))
  if (at.length === 0) return `the launch carries no ${flag}; the pool names ${wanted}`
  if (at.length > 1) return `the launch carries ${flag} ${String(at.length)} times`
  const value = args[at[0]! + 1]
  return value === wanted ? null : `the launch carries ${flag} ${value ?? '(nothing)'}; the pool names ${wanted}`
}

/**
 * **Why the argv a Claude pane starts with lacks its pool's mode or allowlist
 * flag, or `null`.** Each configured flag must appear once, with the pool's
 * value after it.
 */
export function launchArgsWhy(args: readonly string[], agent: PoolAgentConfig): string | null {
  return (
    (agent.permissionMode === undefined ? null : flagWhy(args, '--permission-mode', agent.permissionMode)) ??
    (agent.settings === undefined ? null : flagWhy(args, '--settings', agent.settings))
  )
}

const isObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const objectOf = (text: string): Readonly<Record<string, unknown>> | null => {
  try {
    const parsed: unknown = JSON.parse(text)
    return isObject(parsed) ? parsed : null
  } catch {
    return null
  }
}

/**
 * **Why the settings file a pool names holds no allowlist, or `null`.** `text`
 * is the file as read, `null` when it is missing or unreadable. An allowlist
 * is a `permissions.allow` array of rule strings, which is what `dontAsk`
 * runs against; an empty one is still a list the person wrote.
 */
export function allowlistWhy(path: string, text: string | null): string | null {
  if (text === null) return `the allowlist ${path} is missing or unreadable`
  const settings = objectOf(text)
  if (settings === null) return `the allowlist ${path} is not a JSON object`
  const permissions = settings['permissions']
  const allow = isObject(permissions) ? permissions['allow'] : undefined
  return Array.isArray(allow) && allow.every((rule) => typeof rule === 'string')
    ? null
    : `the allowlist ${path} names no permissions.allow list`
}

/**
 * **Why the Claude login file cannot hold a trust entry, or `null`.** The
 * launcher records trust in this file before the pane opens; a login with no
 * readable file opens on Claude's first-run and trust screens instead.
 */
export function claudeLoginWhy(file: string, text: string | null): string | null {
  if (text === null) return `the Claude login file ${file} is missing or unreadable, so no trust entry can be recorded`
  return objectOf(text) === null ? `the Claude login file ${file} is not a JSON object` : null
}

/** **Why the Claude login file does not trust `cwd`, or `null`.** Read after the launcher records it. */
export function claudeTrustWhy(cwd: string, file: string, text: string | null): string | null {
  const login = claudeLoginWhy(file, text)
  if (login !== null) return login
  const projects = objectOf(text!)?.['projects']
  const entry = isObject(projects) ? projects[cwd] : undefined
  return isObject(entry) && entry['hasTrustDialogAccepted'] === true
    ? null
    : `the Claude login file ${file} has no trust entry for ${cwd}`
}
