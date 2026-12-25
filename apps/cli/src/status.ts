import { homedir } from 'node:os'
import { readdir, stat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import {
  codexAccountLine, statusSeed, instanceStatus, statusLog, STATUS_IGNORED_KINDS, POOL_READING_MAX_AGE, type InstanceStatus,
  ReadModelStreamLineV1, ReadModelV1, ReadModelV2, statusProjectionOfLog, streamLineOf,
} from '@positronic/deciding'
import type { CodexAccountSnapshot, ReadModel, ReadModelStreamLine } from '@positronic/deciding'
import { handoffRecords, herdrSession, readLogLines, readTail, readText, runHerdr } from '@positronic/runtime'
import { readConfig } from './install-config.js'
import { stateDir } from './control.js'
import type { Env } from './control.js'
import { defaultLocksRoot, machineLocks } from '../../../packages/locks/src/index.js'
import { runClaimIsLive } from '../../daemon/src/claim.js'
import { runLogEnded } from './active-run.js'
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
      const cache = emptyCache()
      const model = await snapshot(config, env, home, cache, currentChatPane(config))
      const stdout = parsed.json ? JSON.stringify(model, null, 2) + '\n'
        : terminal(model, parsed.folder, latestCodexAccount(cache)) + await hostStatus(config, env, home)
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
type Cache = {
  readonly logs: Map<string, { modified: number; size: number; log: ReturnType<typeof statusLog> }>
  readonly tails: Map<string, { modified: number; size: number; ended: boolean; at: number }>
}
const emptyCache = (): Cache => ({ logs: new Map(), tails: new Map() })

async function entriesAt(path: string) {
  try {
    return await readdir(path, { withFileTypes: true })
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return []
    throw error
  }
}

/** How much of a log's end says whether the run ended. A daemon writes little after `run.ended`. */
const TAIL_BYTES = 64 * 1024
/** How many older ended or dead logs a status reads to find a pool's last reading. */
const OLD_LOGS_READ = 1

type RunFile = { readonly id: string; readonly path: string; readonly modified: number; readonly size: number }

/** Whether the log ended, and when it last wrote, from its last lines alone. */
async function tailOf(file: RunFile, cache: Cache) {
  const known = cache.tails.get(file.path)
  if (known?.modified === file.modified && known.size === file.size) return known
  const text = await readTail(file.path, TAIL_BYTES)
  if (text === null) return null
  let at = Math.floor(file.modified)
  for (const line of text.trimEnd().split('\n').reverse()) {
    try {
      const event = JSON.parse(line) as { at?: unknown }
      if (typeof event.at === 'number') at = event.at
      break
    } catch { /* A torn final write; the line before it is whole. */ }
  }
  const tail = { modified: file.modified, size: file.size, ended: runLogEnded(text), at }
  cache.tails.set(file.path, tail)
  return tail
}

async function runFiles(runs: string): Promise<RunFile[]> {
  const files = await Promise.all((await entriesAt(runs)).filter(entry => entry.isDirectory()).map(async entry => {
    const path = join(runs, entry.name, 'log.jsonl')
    const info = await stat(path).catch((error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null
      throw error
    })
    return info ? { id: entry.name, path, modified: info.mtimeMs, size: info.size } : null
  }))
  return files.filter(file => file !== null).sort((a, b) => b.modified - a.modified)
}

/**
 * Every run a live daemon holds is read. An older log is read only while it can still answer for
 * a pool: it wrote inside the reading's life, or it is the newest other log and a pool has no reading.
 * A run whose log never ended and that no daemon holds is named in `unended`, not shown as running.
 */
async function snapshot(config: Config, env: Env, home: string, cache: Cache, pane?: string) {
  const root = stateDir(config.name, env, home)
  const work = join(root, 'work', 'handoffs')
  const seed = statusSeed(config, Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC')
  const locks = machineLocks({ instance: config.name, root: defaultLocksRoot(env, home) })
  const now = Date.now()
  const found = []
  for (const file of await runFiles(join(root, 'runs'))) {
    const tail = await tailOf(file, cache)
    if (tail === null) continue
    const live = !tail.ended && await runClaimIsLive(locks, config.name, file.id)
    found.push({ file, tail, live })
  }
  const unread = new Set(Object.keys(seed.pools ?? {}))
  const logs = []
  let old = 0
  for (const { file, tail, live } of [...found].sort((a, b) => Number(b.live) - Number(a.live))) {
    if (!live && now - file.modified > POOL_READING_MAX_AGE) {
      if (unread.size === 0 || old >= OLD_LOGS_READ) continue
      old += 1
    }
    let cached = cache.logs.get(file.path)
    if (cached?.modified !== file.modified || cached.size !== file.size) {
      const lines = await readLogLines(file.path, STATUS_IGNORED_KINDS)
      if (lines === null) continue
      cached = { log: statusLog(lines, seed, Math.floor(file.modified)), modified: file.modified, size: file.size }
      cache.logs.set(file.path, cached)
    }
    for (const pool of Object.keys(cached.log.readings ?? {})) unread.delete(pool)
    // The lines status skips still date the run.
    const { run } = cached.log
    logs.push(run === null ? cached.log : { ...cached.log, run: { ...run, updatedAt: tail.at } })
  }
  const unended = found.filter(({ tail, live }) => !tail.ended && !live)
    .map(({ file, tail }) => ({ id: file.id, updatedAt: tail.at }))
    .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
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
    logs, handoffs, await poolCapsForInstance(config), now, pane, unended)
}

/** The newest account answer any run logged. */
const latestCodexAccount = (cache: Cache): CodexAccountSnapshot | undefined =>
  [...cache.logs.values()].flatMap(({ log }) => log.codexAccount ?? []).sort((a, b) => b.readAt - a.readAt)[0]

function codexAccountLines(model: InstanceStatus, account: CodexAccountSnapshot | undefined): string[] {
  if (account === undefined) return []
  const holds = model.pools.flatMap(({ id, held, percent }) =>
    held === null || held === 'usage-limit' || held === 'usage-limit-retry' || percent === null ? []
      : [`${id}: ${held === 'day-share' ? "day's share" : held} ${percent}%`])
  return [codexAccountLine(account), ...holds]
}

function unendedLine(unended: InstanceStatus['unended'], folder: string): string[] {
  const [newest] = unended
  if (newest === undefined) return []
  const where = /^[\w./-]+$/.test(folder) ? folder : `'${folder.replaceAll("'", "'\\''")}'`
  const command = `positronic run end ${newest.id} --folder ${where}`
  return [unended.length === 1 ? `1 run never ended and no daemon holds it: ${newest.id}; end it with: ${command}`
    : `${unended.length} runs never ended and no daemon holds them, newest ${newest.id}; end them one at a time, starting with: ${command}`]
}

function terminal(model: InstanceStatus, folder: string, account?: CodexAccountSnapshot): string {
  const lines = model.runs.map(item =>
    `${model.runs.length > 1 ? item.id + ' ' : ''}${item.title ?? 'unknown'} — ${item.phase} on ${item.lane ?? 'no lane'}; ${item.rows} rows; ${item.openDecisions} open decisions from this run`)
  if (!lines.length) lines.push('No run')
  const chat = model.chat
  lines[0] += '; origins: run, handoff, chat, ask' + (chat === null ? '.'
    : `; chat 5h ${chat.percent}%, 7d ${chat.weekPercent === null ? 'unknown' : `${chat.weekPercent}%`}.`)
  for (const h of model.handoffs) lines.push(`handoff ${h.id} — ${h.state}`)
  for (const pool of model.pools) {
    const share = pool.percent === null ? 'unknown' : `${+pool.percent.toFixed(1)}%`
    const amount = pool.amount === null ? '' : ` ${pool.amount}/${pool.whole} ${pool.unit}`
    const hold = pool.held === 'usage-limit-retry' ? '; held for a usage limit (reset unknown)'
      : pool.held === 'usage-limit' ? '; held for a usage limit' +
        (pool.resetAt === null ? '' : ` (reset ${new Date(pool.resetAt).toISOString()})`) : ''
    lines.push(`pool ${pool.id} — ${share}${amount}${hold}${pool.freshness === 'stale' || pool.amountFreshness === 'stale' ? ' stale' : ''}`)
  }
  lines.push(...codexAccountLines(model, account), ...unendedLine(model.unended, folder))
  if (model.stale) lines.unshift('stale')
  return lines.join('\n') + '\n'
}

async function followInstance(parsed: Parsed, follow: Follow, env: Env, home: string) {
  const cache = emptyCache()
  let previous = ''
  let last: InstanceStatus | undefined
  let settings = ''
  while (!follow.signal.aborted) {
    let model: InstanceStatus
    try {
      const config = await readConfig(parsed.folder)
      const key = JSON.stringify(config)
      if (settings !== key) {
        cache.logs.clear()
        settings = key
      }
      model = await snapshot(config, env, home, cache, currentChatPane(config))
      last = model
    } catch (error) {
      if (!last) throw error
      model = { ...last, stale: true }
    }
    const line = parsed.json ? JSON.stringify(model) + '\n' : terminal(model, parsed.folder, latestCodexAccount(cache))
    if (line !== previous) follow.write(line)
    previous = line
    await sleep(follow.intervalMs ?? 1000, undefined, { signal: follow.signal }).catch(() => undefined)
  }
}

function usage(): CommandResult {
  return { code: 2, stdout: '', stderr: 'usage: positronic status [--json [--version 1|2|3]] [--follow] --folder <instance folder>\n' }
}
