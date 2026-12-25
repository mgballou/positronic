import { homedir } from 'node:os'
import { readdir, stat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import {
  codexAccountLine, statusSeed, instanceStatus, statusLog, type InstanceStatus,
  ReadModelStreamLineV1, ReadModelV1, ReadModelV2, statusProjectionOfLog, streamLineOf,
} from '@positronic/deciding'
import type { CodexAccountSnapshot, ReadModel, ReadModelStreamLine } from '@positronic/deciding'
import { handoffRecords, herdrSession, readText, runHerdr } from '@positronic/runtime'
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
    if (parsed.version === 3 && parsed.follow && follow) {
      await followInstance(parsed, follow, env, home)
      return { code: 0, stdout: '', stderr: '' }
    }
    const config = await readConfig(parsed.folder)
    if (parsed.version === 3) {
      const cache: Cache = new Map()
      const model = await snapshot(config, env, home, cache, currentChatPane(config))
      const stdout = parsed.json ? JSON.stringify(model, null, 2) + '\n'
        : terminal(model, latestCodexAccount(cache)) + await hostStatus(config, env, home)
      return { code: 0, stdout, stderr: '' }
    }
    if (parsed.follow && follow !== undefined) {
      await followLog(parsed.folder, follow, env, home)
      return { code: 0, stdout: '', stderr: '' }
    }
    const { model } = await readInstanceStatus(parsed.folder, env, home)
    validateReadModel(model)
    return {
      code: 0,
      stdout: parsed.version === 1 ? `${JSON.stringify(model, null, 2)}\n` : formatStatus(model, true, undefined, await poolCapsForInstance(config)),
      stderr: '',
    }
  } catch (error) {
    return { code: 1, stdout: '', stderr: `${String(error)}\n` }
  }
}

export function summaryOf(model: ReadModel, chatPane?: string): string {
  const summary = `${model.run.title || 'No run'} — ${model.run.phase} on ${model.run.lane ?? 'no lane'}; ${model.rows.length} rows; ${model.prompts.decisions.length} open decisions; origins: run, handoff, chat, ask.`
  const chat = chatPane === undefined
    ? undefined
    : model.window.readings.filter((reading) => reading.kind === 'reading' && reading.source === chatPane)
      .filter((reading) => reading.kind === 'reading' && reading.paneState === 'working')
      .at(-1)
  return chat?.kind !== 'reading'
    ? summary
    : `${summary.slice(0, -1)}; chat 5h ${chat.percent}%, 7d ${chat.weekPercent === null ? 'unknown' : `${chat.weekPercent}%`}.`
}

export function formatStatus(model: ReadModel, json: boolean, chatPane?: string, caps: Awaited<ReturnType<typeof poolCapsForInstance>> = []): string {
  if (!json) return `${summaryOf(model, chatPane)}\n`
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

type Parsed = { readonly folder: string; readonly json: boolean; readonly follow: boolean; readonly version: number }

function parseArgs(args: readonly string[]): Parsed | null {
  let folder: string | undefined
  let json = false
  let follow = false
  let version: number | undefined
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === '--json' && !json) json = true
    else if (arg === '--follow' && !follow) follow = true
    else if (arg === '--version' && version === undefined && ['1', '2', '3'].includes(args[index + 1] ?? '')) {
      version = Number(args[++index])
    } else if (arg === '--folder' && folder === undefined && args[index + 1]) {
      folder = args[index + 1]
      index += 1
    } else return null
  }
  if (version !== undefined && (!json || (follow && version === 2))) return null
  return folder !== undefined && isAbsolute(folder) ? { folder, json, follow, version: version ?? (!json ? 3 : follow ? 1 : 2) } : null
}

/**
 * **The event stream: the latest run log, re-projected whenever it changes.**
 *
 * Each line is projected from the whole log, as `status --json` projects it,
 * so a patch can never carry less than a fresh snapshot would. A new latest
 * log, which is a new run, opens with a snapshot of its own.
 */
async function followLog(folder: string, follow: Follow, env: Env, home: string): Promise<void> {
  let shown: { readonly path: string | null; readonly text: string; readonly model: ReadModel } | null = null
  while (!follow.signal.aborted) {
    const path = await latestLog(folder, env, home)
    const text = path === null ? '' : await readText(path)
    if (text !== null && (shown === null || path !== shown.path || text !== shown.text)) {
      const { model } = statusProjectionOfLog(text.split('\n'), null)
      validateReadModel(model)
      const line = streamLineOf(shown === null || path !== shown.path ? null : shown.model, model)
      if (line !== null) follow.write(`${JSON.stringify(validStreamLine(line))}\n`)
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
  const entries = await entriesAt(runs)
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

type Config = Awaited<ReturnType<typeof readConfig>>
type Cache = Map<string, { modified: number; size: number; log: ReturnType<typeof statusLog> }>

async function entriesAt(path: string) {
  try {
    return await readdir(path, { withFileTypes: true })
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return []
    throw error
  }
}

async function snapshot(config: Config, env: Env, home: string, cache: Cache, pane?: string) {
  const root = stateDir(config.name, env, home)
  const runs = join(root, 'runs')
  const work = join(root, 'work', 'handoffs')
  const seed = statusSeed(config, Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC')
  const logs = []
  for (const entry of await entriesAt(runs)) {
    if (!entry.isDirectory()) continue
    const path = join(runs, entry.name, 'log.jsonl')
    const info = await stat(path).catch((error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null
      throw error
    })
    if (!info) continue
    const cached = cache.get(path)
    if (cached?.modified === info.mtimeMs && cached.size === info.size) {
      logs.push(cached.log)
      continue
    }
    const text = await readText(path)
    if (text === null) continue
    const log = statusLog(text.split('\n'), seed, Math.floor(info.mtimeMs))
    cache.set(path, { log, modified: info.mtimeMs, size: info.size })
    logs.push(log)
  }
  const handoffs = []
  for (const entry of await entriesAt(work)) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue
    const path = join(work, entry.name)
    const record = await handoffRecords.read(path)
    if (record) handoffs.push({
      id: record.id, state: record.state, sourceRunId: null, updatedAt: Math.floor((await stat(path)).mtimeMs),
    })
  }
  handoffs.sort((a, b) => a.id.localeCompare(b.id))
  return instanceStatus({ seed, lanes: config.lanes, integrations: config.integrations ?? [], harnesses: config.tasks.harnesses },
    logs, handoffs, await poolCapsForInstance(config), Date.now(), pane)
}

/** The newest account answer any run logged. */
const latestCodexAccount = (cache: Cache): CodexAccountSnapshot | undefined =>
  [...cache.values()].flatMap(({ log }) => log.codexAccount ?? []).sort((a, b) => b.readAt - a.readAt)[0]

function codexAccountLines(model: InstanceStatus, account: CodexAccountSnapshot | undefined): string[] {
  if (account === undefined) return []
  const holds = model.pools.flatMap(({ id, held, percent }) =>
    held === null || held === 'usage-limit' || held === 'usage-limit-retry' || percent === null ? []
      : [`${id}: ${held === 'day-share' ? "day's share" : held} ${percent}%`])
  return [codexAccountLine(account), ...holds]
}

function terminal(model: InstanceStatus, account?: CodexAccountSnapshot): string {
  const lines = model.runs.map(item =>
    `${model.runs.length > 1 ? item.id + ' ' : ''}${item.title ?? 'unknown'} — ${item.phase} on ${item.lane ?? 'no lane'}; ${item.rows} rows; ${item.openDecisions} open decisions`)
  if (!lines.length) lines.push('No run')
  const chat = model.chat
  lines[0] += '; origins: run, handoff, chat, ask' + (chat === null ? '.'
    : `; chat 5h ${chat.percent}%, 7d ${chat.weekPercent === null ? 'unknown' : `${chat.weekPercent}%`}.`)
  for (const h of model.handoffs) lines.push(`handoff ${h.id} — ${h.state}`)
  for (const pool of model.pools) {
    const share = pool.percent === null ? 'unknown' : `${pool.percent}%`
    const amount = pool.amount === null ? '' : ` ${pool.amount}/${pool.whole} ${pool.unit}`
    const hold = pool.held === 'usage-limit-retry' ? '; held for a usage limit (reset unknown)'
      : pool.held === 'usage-limit' ? '; held for a usage limit' +
        (pool.resetAt === null ? '' : ` (reset ${new Date(pool.resetAt).toISOString()})`) : ''
    lines.push(`pool ${pool.id} — ${share}${amount}${hold}${pool.freshness === 'stale' || pool.amountFreshness === 'stale' ? ' stale' : ''}`)
  }
  lines.push(...codexAccountLines(model, account))
  if (model.stale) lines.unshift('stale')
  return lines.join('\n') + '\n'
}

async function followInstance(parsed: Parsed, follow: Follow, env: Env, home: string) {
  const cache: Cache = new Map()
  let previous = ''
  let last: InstanceStatus | undefined
  let settings = ''
  while (!follow.signal.aborted) {
    let model: InstanceStatus
    try {
      const config = await readConfig(parsed.folder)
      const key = JSON.stringify(config)
      if (settings !== key) {
        cache.clear()
        settings = key
      }
      model = await snapshot(config, env, home, cache, currentChatPane(config))
      last = model
    } catch (error) {
      if (!last) throw error
      model = { ...last, stale: true }
    }
    const line = parsed.json ? JSON.stringify(model) + '\n' : terminal(model, latestCodexAccount(cache))
    if (line !== previous) follow.write(line)
    previous = line
    await sleep(follow.intervalMs ?? 1000, undefined, { signal: follow.signal }).catch(() => undefined)
  }
}

function usage(): CommandResult {
  return { code: 2, stdout: '', stderr: 'usage: positronic status [--json [--version 1|2|3]] [--follow] --folder <instance folder>\n' }
}
