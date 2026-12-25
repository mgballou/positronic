import { homedir } from 'node:os'
import { readdir, stat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import { codexAccountLine, ReadModelStreamLineV1, ReadModelV1, ReadModelV2, statusProjectionOfLog, streamLineOf } from '@positronic/deciding'
import type { CodexAccountSnapshot, ReadModel, ReadModelStreamLine } from '@positronic/deciding'
import { herdrSession, readText, runHerdr } from '@positronic/runtime'
import { readConfig } from './install-config.js'
import { stateDir } from './control.js'
import type { Env } from './control.js'
import { command } from './command.js'
import { hostStatus } from './hosts.js'
import { poolCapsForInstance } from './pool-cap.js'

type CommandResult = { readonly code: number; readonly stdout: string; readonly stderr: string }

/** Where `--follow` writes, and what ends it. The command runs until `signal` aborts. */
export type Follow = {
  readonly signal: AbortSignal
  readonly write: (text: string) => void
  readonly intervalMs?: number
}

export async function status(args: readonly string[], follow?: Follow, env: Env = process.env, home = homedir()): Promise<CommandResult> {
  try {
    const parsed = parseArgs(args)
    if (parsed === null || (parsed.follow && follow === undefined)) return usage()
    const config = await readConfig(parsed.folder)
    const chatPane = currentChatPane(config)
    if (parsed.follow && follow !== undefined) {
      await followLog(parsed.folder, parsed.json, follow, env, home, chatPane)
      return { code: 0, stdout: '', stderr: '' }
    }
    const { model, codexAccount } = await readInstanceStatus(parsed.folder, env, home)
    validateReadModel(model)
    return {
      code: 0,
      stdout: formatStatus(model, parsed.json, chatPane, await poolCapsForInstance(config), codexAccount)
        + (parsed.json ? '' : await hostStatus(config, env, home)),
      stderr: '',
    }
  } catch (error) {
    return { code: 1, stdout: '', stderr: `${String(error)}\n` }
  }
}

export function summaryOf(model: ReadModel, chatPane?: string, codexAccount?: CodexAccountSnapshot): string {
  const summary = `${model.run.title || 'No run'} — ${model.run.phase} on ${model.run.lane ?? 'no lane'}; ${model.rows.length} rows; ${model.prompts.decisions.length} open decisions; origins: run, handoff, chat, ask.`
  const chat = chatPane === undefined
    ? undefined
    : model.window.readings.filter((reading) => reading.kind === 'reading' && reading.source === chatPane)
      .filter((reading) => reading.kind === 'reading' && reading.paneState === 'working')
      .at(-1)
  const headline = chat?.kind !== 'reading'
    ? summary
    : `${summary.slice(0, -1)}; chat 5h ${chat.percent}%, 7d ${chat.weekPercent === null ? 'unknown' : `${chat.weekPercent}%`}.`
  if (codexAccount === undefined) return headline
  const holds = Object.entries(model.pools.readings).flatMap(([name, pool]) => pool.shape === 'window' && pool.held !== null
    ? [`${name}: ${pool.held === 'day-share' ? "day's share" : pool.held} ${pool.percent}%`]
    : [])
  return [headline, codexAccountLine(codexAccount), ...holds].join('\n')
}

export function formatStatus(model: ReadModel, json: boolean, chatPane?: string, caps: Awaited<ReturnType<typeof poolCapsForInstance>> = [], codexAccount?: CodexAccountSnapshot): string {
  if (!json) return `${summaryOf(model, chatPane, codexAccount)}\n`
  return `${JSON.stringify(ReadModelV2.parse({ ...model, version: 2, effectivePoolCaps: caps }), null, 2)}\n`
}

/** Resolve the named chat agent to its current pane because window readings record pane IDs. */
function currentChatPane(config: Awaited<ReturnType<typeof readConfig>>): string | undefined {
  try {
    const response: unknown = JSON.parse(runHerdr(command, herdrSession(config), 'agent', 'get', config.name))
    if (typeof response !== 'object' || response === null || !('result' in response)) return undefined
    const result = response.result
    if (typeof result !== 'object' || result === null || !('agent' in result)) return undefined
    const agent = result.agent
    if (typeof agent !== 'object' || agent === null) return undefined
    if ('pane_id' in agent && typeof agent.pane_id === 'string') return agent.pane_id
    return 'pane' in agent && typeof agent.pane === 'string' ? agent.pane : undefined
  } catch {
    return undefined
  }
}

type Parsed = { readonly folder: string; readonly json: boolean; readonly follow: boolean }

function parseArgs(args: readonly string[]): Parsed | null {
  let folder: string | undefined
  let json = false
  let follow = false
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === '--json' && !json) json = true
    else if (arg === '--follow' && !follow) follow = true
    else if (arg === '--folder' && folder === undefined && args[index + 1]) {
      folder = args[index + 1]
      index += 1
    } else return null
  }
  return folder !== undefined && isAbsolute(folder) ? { folder, json, follow } : null
}

/**
 * **The event stream: the latest run log, re-projected whenever it changes.**
 *
 * Each line is projected from the whole log, as `status --json` projects it,
 * so a patch can never carry less than a fresh snapshot would. A new latest
 * log, which is a new run, opens with a snapshot of its own. The terminal form
 * prints the summary line each time it changes.
 */
async function followLog(folder: string, json: boolean, follow: Follow, env: Env, home: string, chatPane?: string): Promise<void> {
  let shown: { readonly path: string | null; readonly text: string; readonly model: ReadModel } | null = null
  let summary = ''
  while (!follow.signal.aborted) {
    const path = await latestLog(folder, env, home)
    const text = path === null ? '' : await readText(path)
    if (text !== null && (shown === null || path !== shown.path || text !== shown.text)) {
      const { model, codexAccount } = statusProjectionOfLog(text.split('\n'), null)
      validateReadModel(model)
      const line = streamLineOf(shown === null || path !== shown.path ? null : shown.model, model)
      const nextSummary = summaryOf(model, chatPane, codexAccount)
      if (json && line !== null) follow.write(`${JSON.stringify(validStreamLine(line))}\n`)
      if (!json && nextSummary !== summary) follow.write(`${nextSummary}\n`)
      summary = nextSummary
      shown = { path, text, model }
    }
    await sleep(follow.intervalMs ?? 250, undefined, { signal: follow.signal }).catch(() => undefined)
  }
}

/** The run's seed is not in its log, so the model names what that hides rather than guessing it. */
export async function readInstanceStatus(folder: string, env: Env = process.env, home = homedir()): Promise<ReturnType<typeof statusProjectionOfLog>> {
  const path = await latestLog(folder, env, home)
  if (path === null) return statusProjectionOfLog([], null)
  const text = await readText(path)
  if (text === null) throw new Error(`The selected run log disappeared: ${path}`)
  return statusProjectionOfLog(text.split('\n'), null)
}

async function latestLog(folder: string, env: Env, home: string): Promise<string | null> {
  const config = await readConfig(folder)
  const runs = join(stateDir(config.name, env, home), 'runs')
  let entries
  try {
    entries = await readdir(runs, { withFileTypes: true })
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null
    throw error
  }

  const logs = await Promise.all(entries.filter((entry) => entry.isDirectory()).map(async (entry) => {
    const path = join(runs, entry.name, 'log.jsonl')
    try {
      return { path, modified: (await stat(path)).mtimeMs }
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null
      throw error
    }
  }))
  return logs.filter((log) => log !== null).sort((left, right) => right.modified - left.modified)[0]?.path ?? null
}

/** The one validator: the strict schema the JSON Schema files are generated from. */
function validateReadModel(model: ReadModel): void {
  const checked = ReadModelV1.safeParse(model)
  if (!checked.success) throw new Error(`The status read model does not match version 1: ${checked.error.message}`)
}

function validStreamLine(line: ReadModelStreamLine): ReadModelStreamLine {
  const checked = ReadModelStreamLineV1.safeParse(line)
  if (!checked.success) throw new Error(`The status stream line does not match version 1: ${checked.error.message}`)
  return line
}

function usage(): CommandResult {
  return { code: 2, stdout: '', stderr: 'usage: positronic status [--json] [--follow] --folder <instance folder>\n' }
}
