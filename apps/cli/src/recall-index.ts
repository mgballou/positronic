import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
// Transcript files need hardlinks for live append visibility; runtime exposes record writers, not hardlinking.
// eslint-disable-next-line no-restricted-imports
import { link, mkdir, readdir, rmdir, stat, unlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { execFileSync } from 'node:child_process'
import type { RecallMemexConfig } from '../../../packages/deciding/src/config.js'
import { namesFor } from '../../../packages/deciding/src/names.js'
import type { InstallConfig, RecallInstallMemexConfig } from './install-config.js'
import type { SchedulerPlatform } from './scheduler-files.js'
import { jobVariable } from './schedule-parse.js'
import type { Command } from './command.js'
import { command } from './command.js'
import { readText, replaceFile } from '@positronic/runtime'

export const CONFIG_TOML_HEADER = '# Written by positronic recall install.'
export const indexMinuteFor = (label: string): number => Number.parseInt(createHash('sha256').update(label).digest('hex').slice(0, 8), 16) % 60
const expandHome = (path: string, home: string): string => path.startsWith('~/') ? join(home, path.slice(2)) : path
const xml = (value: string): string => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
const sysd = (value: string): string => `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%').replaceAll('$', () => '$$')}"`
const sysdWorkingDirectory = (value: string): string => value.replaceAll('\\', '\\\\').replaceAll(' ', '\\x20').replaceAll('%', '%%')
const sysdEnvironment = (key: string, value: string): string => `Environment="${`${key}=${value}`.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%')}"`
const toml = (value: string): string => JSON.stringify(value)

export type RecallIndexConfig = RecallInstallMemexConfig
export type RecallIndexPlan = { root: string; label: string; claude: string; source: string; scopeDir: string | null; sources: readonly string[]; projects: readonly string[] | null; since: string | null; exclude: readonly string[]; embeddings: boolean; modelCache: string; binary: string; hour: number; minute: number; weekday: number | null }
type RecallJobInstance = Pick<InstallConfig, 'name' | 'folder' | 'recall'> & { scope?: InstallConfig['scope'] }

export function recallPlan(config: RecallJobInstance, home: string): RecallIndexPlan | null {
  if (!config.recall || typeof config.recall === 'boolean') return null
  const block = config.recall.memex
  const label = block.label ?? namesFor(config.name).recallIndexJobLabel
  const root = expandHome(block.root, home).replace(/\/+$/, '')
  if (config.scope && config.scope.recall !== root) throw new Error('recall.memex.root must equal scope.recall')
  const claude = expandHome(block.claude, home).replace(/\/+$/, '')
  const projects = block.projects ?? null
  const since = block.since ?? null
  const scopeDir = projects === null && since === null ? null : join(root, 'scope/claude')
  const schedule = block.schedule
  const minute = schedule.minute ?? indexMinuteFor(label)
  return {
    root, label, claude, source: scopeDir ?? claude, scopeDir,
    sources: ['claude', ...block.clis], projects, since,
    exclude: block.exclude, embeddings: block.embeddings,
    modelCache: expandHome(block.modelCache ?? join(root, '.fastembed_cache'), home),
    binary: expandHome(block.binary ?? 'memex', home),
    hour: schedule.hour, minute,
    weekday: schedule.every === 'week' ? (schedule.weekday ?? 0) : null,
  }
}

export function configTomlFor(config: RecallIndexConfig): string {
  return [CONFIG_TOML_HEADER, '# A search must never fill this index from machine defaults.', 'auto_index_on_search = false',
    `embeddings = ${config.embeddings === false ? 'false' : 'true'}`,
    `exclude_paths = [${(config.exclude ?? []).map(toml).join(', ')}]`, ''].join('\n')
}

export async function writeMemexConfig(root: string, text: string): Promise<void> {
  await mkdir(root, { recursive: true })
  const path = join(root, 'config.toml')
  const previous = await readText(path)
  if (previous !== null && !previous.startsWith(CONFIG_TOML_HEADER)) throw new Error(`refusing to overwrite hand-written memex config: ${path}`)
  await replaceFile(path, text)
}

function indexArgs(plan: RecallIndexPlan): string[] {
  const args = ['index', '--no-update-check', '--non-interactive', '--root', plan.root, '--claude-path', plan.source, plan.embeddings ? '--embeddings' : '--no-embeddings']
  for (const source of plan.sources) args.push('--only-source', source)
  return args
}

export function recallJobFiles(config: RecallJobInstance, home: string, platform: SchedulerPlatform, node: string, cli: string): Record<string, string> {
  const plan = recallPlan(config, home)
  if (!plan) throw new Error('Recall indexing is not configured; fix: add recall.memex to positronic.config.json')
  const label = plan.label
  const directory = platform === 'darwin' ? join(home, 'Library/LaunchAgents') : join(home, '.config/systemd/user')
  const runArgs = [node, cli, 'recall', 'index', '--folder', config.folder]
  if (platform === 'darwin') {
    const calendar = [`<key>Hour</key><integer>${plan.hour}</integer>`, `<key>Minute</key><integer>${plan.minute}</integer>`, ...(plan.weekday === null ? [] : [`<key>Weekday</key><integer>${plan.weekday}</integer>`])].join('')
    const plist = `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>Label</key><string>${xml(label)}</string><key>ProgramArguments</key><array>${runArgs.map(arg => `<string>${xml(arg)}</string>`).join('')}</array><key>WorkingDirectory</key><string>${xml(config.folder)}</string><key>StartCalendarInterval</key><dict>${calendar}</dict><key>Nice</key><integer>10</integer><key>LowPriorityIO</key><true/><key>EnvironmentVariables</key><dict><key>HOME</key><string>${xml(home)}</string><key>PATH</key><string>${xml(process.env.PATH ?? '/usr/bin:/bin')}</string><key>FASTEMBED_CACHE_DIR</key><string>${xml(plan.modelCache)}</string><key>HF_HOME</key><string>${xml(plan.modelCache)}</string></dict></dict></plist>\n`
    return { [join(directory, `${label}.plist`)]: plist }
  }
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
  const day = plan.weekday === null ? '' : `${days[plan.weekday]} `
  const timer = `[Unit]\nDescription=Positronic recall index ${config.name}\n[Timer]\nOnCalendar=${day}*-*-* ${String(plan.hour).padStart(2, '0')}:${String(plan.minute).padStart(2, '0')}:00\nUnit=${label}.service\n[Install]\nWantedBy=timers.target\n`
  const service = `[Unit]\nDescription=Positronic recall index ${config.name}\n[Service]\nType=oneshot\nWorkingDirectory=${sysdWorkingDirectory(config.folder)}\nExecStart=${runArgs.map(sysd).join(' ')}\nNice=10\nIOSchedulingClass=idle\n${sysdEnvironment('PATH', process.env.PATH ?? '/usr/bin:/bin')}\n${sysdEnvironment('FASTEMBED_CACHE_DIR', plan.modelCache)}\n${sysdEnvironment('HF_HOME', plan.modelCache)}\n`
  return { [join(directory, `${label}.service`)]: service, [join(directory, `${label}.timer`)]: timer }
}

export async function writeRecallJob(config: RecallJobInstance, home: string, platform: SchedulerPlatform, node: string, cli: string): Promise<string[]> {
  const files = recallJobFiles(config, home, platform, node, cli)
  const paths = Object.keys(files)
  for (const path of paths) {
    await mkdir(dirname(path), { recursive: true })
    await replaceFile(path, files[path]!)
  }
  return paths
}

export async function installRecallJob(config: RecallJobInstance, home: string, platform: SchedulerPlatform, node: string, cli: string, run: Command = command, uid = String(process.getuid?.() ?? 0)): Promise<string[]> {
  const plan = recallPlan(config, home)
  if (!plan) throw new Error('Recall indexing is not configured; fix: add recall.memex to positronic.config.json')
  const paths = await writeRecallJob(config, home, platform, node, cli)
  if (platform === 'darwin') {
    const target = `gui/${uid}/${plan.label}`
    try { run('launchctl', ['bootout', target]) }
    catch (error) {
      const stderr = error && typeof error === 'object' && 'stderr' in error ? String(error.stderr) : String(error)
      if (!/No such|not loaded|not found|does not exist|Could not find/i.test(stderr)) throw error
    }
    run('launchctl', ['bootstrap', `gui/${uid}`, paths[0]!])
  } else {
    run('systemctl', ['--user', 'daemon-reload'])
    run('loginctl', ['enable-linger'])
    const timer = paths.find(path => path.endsWith('.timer'))
    if (!timer) throw new Error('Recall index timer was not written')
    run('systemctl', ['--user', 'enable', '--now', basename(timer)])
  }
  return paths
}

const integerTag = (text: string, key: string): number | null => {
  const match = new RegExp(`<key>${key}</key>\\s*<integer>(\\d+)</integer>`).exec(text)
  return match?.[1] === undefined ? null : Number(match[1])
}

async function requiredText(path: string): Promise<string> {
  const text = await readText(path)
  if (text === null) throw new Error(`missing recall index job: ${path}`)
  return text
}

/** The embedding model cache the installed job loads from must be the one the config names. */
function modelCacheMatches(plan: RecallIndexPlan, file: string, text: string): void {
  const installed = jobVariable(file, text, 'FASTEMBED_CACHE_DIR')
  if (installed !== plan.modelCache) throw new Error(`recall job loads its model cache from ${installed ?? 'no FASTEMBED_CACHE_DIR'}, not ${plan.modelCache}`)
}

export async function checkRecallJob(config: RecallJobInstance, home: string, platform: SchedulerPlatform): Promise<void> {
  const plan = recallPlan(config, home)
  if (!plan) return
  const directory = platform === 'darwin' ? join(home, 'Library/LaunchAgents') : join(home, '.config/systemd/user')
  const label = plan.label
  if (platform === 'darwin') {
    const text = await requiredText(join(directory, `${label}.plist`))
    if (/RunAtLoad|StartInterval|KeepAlive/.test(text)) throw new Error('recall job has a load or interval trigger')
    if (!/<key>Nice<\/key>\s*<integer>10<\/integer>/.test(text)) throw new Error('recall job has no Nice=10')
    if (!/<key>LowPriorityIO<\/key>\s*<true\/>/.test(text)) throw new Error('recall job has no LowPriorityIO')
    if (integerTag(text, 'Hour') !== plan.hour || integerTag(text, 'Minute') !== plan.minute || integerTag(text, 'Weekday') !== plan.weekday) throw new Error('recall job schedule differs from config')
    modelCacheMatches(plan, `${label}.plist`, text)
  } else {
    const [service, timer] = await Promise.all([requiredText(join(directory, `${label}.service`)), requiredText(join(directory, `${label}.timer`))])
    if (/OnBootSec|OnUnitActiveSec/.test(timer)) throw new Error('recall timer has a boot or interval trigger')
    if (!/^Nice=10$/m.test(service)) throw new Error('recall job has no Nice=10')
    if (!/^IOSchedulingClass=idle$/m.test(service)) throw new Error('recall job has no IOSchedulingClass=idle')
    const day = plan.weekday === null ? '' : `${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][plan.weekday]} `
    const schedule = `${day}*-*-* ${String(plan.hour).padStart(2, '0')}:${String(plan.minute).padStart(2, '0')}:00`
    if (!timer.split(/\r?\n/).includes(`OnCalendar=${schedule}`)) throw new Error('recall job schedule differs from config')
    modelCacheMatches(plan, `${label}.service`, service)
  }
}

/** What `memex stats` says, or null for a readout this does not know. An empty index prints `vectors: none`. */
export function memexStatsIn(stdout: string): { readonly index: string; readonly documents: number; readonly vectors: number } | null {
  const index = /^index:\s*(.+)$/m.exec(stdout)?.[1]?.trim()
  const documents = Number(/^documents:\s*(\d+)$/m.exec(stdout)?.[1])
  const counted = /^vectors:\s*(\d+|none)\b/m.exec(stdout)?.[1]
  const vectors = counted === 'none' ? 0 : Number(counted)
  if (index === undefined || !Number.isFinite(documents) || !Number.isFinite(vectors)) return null
  return { index, documents, vectors }
}

const HOUR_MS = 3_600_000
/** How long past one scheduled period the index may go unwritten; a run can take hours. */
export const RECALL_STALE_SLACK_MS = 6 * HOUR_MS

/**
 * Throws when the index is missing, memex refuses, or embeddings are on and no vector exists.
 * Returns warnings for an empty index, which is a first day, and for one older than its schedule allows.
 */
export async function checkRecallIndex(config: RecallJobInstance, home: string, run: Command, now = Date.now()): Promise<readonly string[]> {
  const plan = recallPlan(config, home)
  if (!plan) return []
  // memex stats creates an index that is not there, so doctor looks before it asks.
  const index = join(plan.root, 'index')
  if (!(await stat(index).then(() => true, () => false))) throw new Error(`missing recall index ${index}`)
  let stdout: string
  try { stdout = run(plan.binary, ['stats', '--no-update-check', '--non-interactive', '--root', plan.root]) }
  catch (error) {
    const stderr = error && typeof error === 'object' && 'stderr' in error ? String(error.stderr).trim() : ''
    throw new Error(`memex stats refused: ${stderr || String(error)}`)
  }
  const stats = memexStatsIn(stdout)
  if (stats === null) throw new Error(`memex stats returned a readout this does not know: ${stdout.trim().split('\n')[0] ?? ''}`)
  if (stats.documents === 0) return ['empty: no transcript is indexed yet, so recall finds nothing']
  if (plan.embeddings && stats.vectors === 0) throw new Error(`${stats.documents} document(s) and no vectors while recall.memex.embeddings is on`)
  const written = await stat(stats.index).then(held => held.mtimeMs, () => null)
  if (written === null) throw new Error(`missing recall index ${stats.index}`)
  const period = (plan.weekday === null ? 24 : 7 * 24) * HOUR_MS
  if (now - written > period + RECALL_STALE_SLACK_MS) return [`stale: last written ${Math.round((now - written) / HOUR_MS)} hours ago; the ${plan.weekday === null ? 'daily' : 'weekly'} schedule allows ${(period + RECALL_STALE_SLACK_MS) / HOUR_MS}`]
  return []
}

export function isRecallIndexConfig(config: RecallJobInstance): config is RecallJobInstance & { recall: { memex: RecallMemexConfig } } {
  return Boolean(config.recall && typeof config.recall === 'object')
}

export async function writeRecallSettings(config: InstallConfig, home: string): Promise<string | null> {
  const plan = recallPlan(config, home)
  if (!plan || !isRecallIndexConfig(config)) return null
  const text = configTomlFor(config.recall.memex)
  await writeMemexConfig(plan.root, text)
  return text
}

function projectName(path: string): string { return basename(path.replace(/\/+$/, '')) }

/**
 * A transcript's project folder and first day. Some sessions record no cwd at all; such a session
 * keeps its first day and a null cwd, so a `since` filter alone can still judge it.
 */
async function head(file: string): Promise<{ cwd: string | null; day: string } | null> {
  const lines = createInterface({ input: createReadStream(file, 'utf8'), crlfDelay: Infinity })
  let firstDay: string | null = null
  try {
    for await (const line of lines) {
      let record: unknown
      try { record = JSON.parse(line) } catch { continue }
      if (!record || typeof record !== 'object') continue
      const row = record as Record<string, unknown>
      if (typeof row.timestamp !== 'string' || !/^\d{4}-\d\d-\d\d/.test(row.timestamp)) continue
      if (typeof row.cwd === 'string') return { cwd: row.cwd, day: row.timestamp.slice(0, 10) }
      firstDay ??= row.timestamp.slice(0, 10)
    }
    return firstDay === null ? null : { cwd: null, day: firstDay }
  } finally { lines.close() }
}

export async function syncScope(plan: RecallIndexPlan): Promise<void> {
  if (!plan.scopeDir) return
  await mkdir(plan.scopeDir, { recursive: true })
  const keep = new Set<string>()
  for (const project of await readdir(plan.claude).catch(() => [])) {
    const inputDir = join(plan.claude, project)
    for (const filename of await readdir(inputDir).catch(() => [])) {
      if (!filename.endsWith('.jsonl')) continue
      const source = join(inputDir, filename)
      const metadata = await head(source)
      if (!metadata || (plan.projects && (metadata.cwd === null || !plan.projects.includes(projectName(metadata.cwd)))) || (plan.since && metadata.day < plan.since)) continue
      const targetDir = join(plan.scopeDir, project)
      const target = join(targetDir, filename)
      keep.add(target)
      await mkdir(targetDir, { recursive: true })
      try {
        const [from, to] = await Promise.all([stat(source), stat(target)])
        if (from.ino === to.ino && from.dev === to.dev) continue
        await unlink(target)
      } catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error }
      await link(source, target)
    }
  }
  for (const project of await readdir(plan.scopeDir)) {
    const dir = join(plan.scopeDir, project)
    for (const filename of await readdir(dir)) {
      const path = join(dir, filename)
      if (!keep.has(path)) await unlink(path)
    }
    if ((await readdir(dir)).length === 0) await rmdir(dir)
  }
}

export async function runRecallIndex(config: InstallConfig, home: string, run: Command, env: Readonly<Record<string, string | undefined>>): Promise<string> {
  const plan = recallPlan(config, home)
  if (!plan || !isRecallIndexConfig(config)) throw new Error('Recall indexing is not configured; fix: add recall.memex to positronic.config.json')
  await writeRecallSettings(config, home)
  await syncScope(plan)
  const variables = { ...env, FASTEMBED_CACHE_DIR: plan.modelCache, HF_HOME: plan.modelCache }
  return run(plan.binary, indexArgs(plan), config.folder, variables)
}

/** The scheduled index may take hours; the CLI's interactive command timeout does not apply. */
export const recallIndexCommand: Command = (program, args, cwd, env) => execFileSync(program, args, {
  ...(cwd === undefined ? {} : { cwd }), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024,
  ...(env === undefined ? {} : { env }),
})
