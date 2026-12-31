#!/usr/bin/env -S tsx
import process from 'node:process'
import { readdir } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

import { questionsCommand, questionsUsage } from './questions-command.js'
import { noteCommand } from './note-command.js'
import { taskGitCommand, taskGitUsage } from './task-git-command.js'
import { run } from './control.js'
import { readMetadata, readText, repository } from '@positronic/runtime'
import { createInterface } from 'node:readline'
import { init } from './install.js'
import { readConfig } from './install-config.js'
import { cliInvocation } from './repair-command.js'
import { startChat, nextStep } from './chat.js'
import { startRunPane } from './run-pane.js'
import { homedir } from 'node:os'
import { dirname } from 'node:path'
import { upgrade } from './upgrade.js'
import { renameCommand } from './rename.js'
import { scheduleForFolder, scheduleStage, wakeResult, laneCommand } from './schedule-command.js'
import { doctor } from './doctor.js'
import { runCheckCommand } from './run-check.js'
import { finishFirstWake } from './first-wake.js'
import { command } from './command.js'
import { queueCheck } from './queue-command.js'
import { queuePropose } from './queue-propose.js'
import { queueEditCommand } from './queue-edit-command.js'
import { runUntilCommand } from './run-until-command.js'
import { writeCapabilities } from './capabilities.js'
import { collect } from './instance-scope.js'
import { handoffCommand, herdrChat } from './handoff-command.js'
import { handoffHarness } from './handoff-runtime.js'
import { controlDir } from './control.js'
import { usage as usageCommand } from './usage-command.js'
import { renderBudgets } from './budgets.js'
import { codexAccountLine } from '@positronic/deciding'
import { instanceLaneSpend, recordLaneSpend } from './lane-spend.js'
import { askCommand } from './ask-command.js'
import { contactCommand } from './contact-command.js'
import { readInstanceList } from './instance-list.js'
import { adopt } from './adopt.js'
import { parseLegacyPathMap } from './legacy-config.js'
import type { LegacyPathMap } from './legacy-config.js'
import { releaseRoot } from './install-release.js'
import { readInstanceStatus, readPoolViews, status } from './status.js'
import { briefCheck } from './brief-check.js'
import { findingsCommand } from './findings.js'
import { supervise } from './supervise.js'
import { scopeRoots } from '@positronic/runtime'
import { exitCode } from '../../daemon/src/exit-code.js'
import { ScheduleUsageError, weeklyCommand } from './weekly-command.js'
import { week } from './week-command.js'
import { poolCapCommand } from './pool-cap.js'
import { settleCommand } from './settle-command.js'
import { recapCommand } from './recap-command.js'
import { remindCommand } from './remind-command.js'

const recallStateRoot = (home: string, env: NodeJS.ProcessEnv): string => {
  const configured = env['XDG_STATE_HOME']
  const stateHome = configured !== undefined && isAbsolute(configured) ? configured : join(home, '.local', 'state')
  return join(stateHome, 'positronic')
}

const askInboxPath = (stateRoot: string, instance: string, id: string): string =>
  join(stateRoot, instance, 'inbox', `${id}.json`)

const clientTagForAsk = async (name: string, folder: string, session: string, askId: string, home: string, env: NodeJS.ProcessEnv): Promise<string> => {
  const inboxAsk = await repository('ask').read(askInboxPath(recallStateRoot(home, env), name, askId))
  const between = inboxAsk?.between
  if (inboxAsk?.status !== 'open' || between === undefined || between.to.instance !== name || between.to.session !== session) {
    throw new Error(`open incoming ask not found: ${askId}`)
  }

  const list = await readInstanceList(home, env)
  const sender = list.instances.find(instance => instance.name === between.from.instance && instance.session === between.from.session)
  const target = list.instances.find(instance => instance.name === name && instance.session === session && resolve(instance.folder) === resolve(folder))
  if (sender === undefined || target === undefined || !target.asks.from.includes(sender.name)) {
    throw new Error(`ask is not authorized by ${name}'s asks.from rule: ${askId}`)
  }
  return sender.name
}

const hasOpenIncomingAsk = async (name: string, home: string, env: NodeJS.ProcessEnv): Promise<boolean> => {
  const inbox = join(recallStateRoot(home, env), name, 'inbox')
  const files = await readdir(inbox).catch(error => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return []
    throw error
  })
  for (const file of files) {
    if (!file.endsWith('.json') || file.endsWith('-answer.json')) continue
    const ask = await repository('ask').read(join(inbox, file))
    if (ask?.status === 'open' && ask.between?.to.instance === name) return true
  }
  return false
}

const runHelp = `Windowed schedule run exits: ${Object.entries(exitCode).map(([name, code]) =>
  `${code} ${name === 'badArguments' ? 'bad arguments' : name}`).join(', ')}.
Skipped and duplicate starts exit 0. Legacy wake reports prompt delivery only.
`

const args = process.argv.slice(2)
const help = args[0] === 'commit' && args[3] === '--' ? false : args.includes('--help') || args.includes('-h')
// Proposal 012, rule 2: a live install is adopted through init, not a separate command.
const adopting = args[0] === 'init' && args[1] === '--adopt'
const adoptUsage = 'usage: positronic init --adopt <instance folder> --backup <backup folder> [--path-map <file>] [--dry-run]\n'
let result
if (adopting && help) {
  result = { code: 0, stdout: adoptUsage, stderr: '' }
} else if (help) {
  result = { code: 0, stdout: 'usage: positronic <init|start|doctor|run end|run until|run --check|upgrade|rename|schedule|schedule stage|lane|wake|recall|handoff|handoffs|queue|usage|budgets|ask|reply|contact|status|pool-cap|remind|recap|week|brief|findings|control verb>\nRecap: recap [<run>] [--path] [--folder <instance folder>]\nEnd a crashed run: run end <run> --folder <instance folder> [--why <text>]\nReminders: remind add <YYYY-MM-DD> [every day|week|month|year] <words> | remind list | remind done <id> | remind snooze <id> <YYYY-MM-DD>\nPool caps: pool-cap --folder <instance folder> [--pool <pool> --concurrency <n> | --lane <lane> --pool <pool> --cap <n>] [--run <live run id>]\nRecall: recall --folder <folder> [--ask-id <incoming ask id>] <question> [--limit <n>] [--json] | recall install --folder <folder> [--dry-run]\nInstall: init [--dry-run] [--from <development skeleton>] [--force] [--herdr-session <name>] [--remote <url>]\nAdopt: init --adopt <instance folder> --backup <backup folder> [--path-map <file>] [--dry-run]\nBrief commands: brief check <file> [--subject-is-time <reason>]\nTask git: ' + taskGitUsage + '\nFindings: findings scope <findings.json> | findings check <findings.json>\nQuestions: ' + questionsUsage + '\nNote: note <words> [--lane <lane>] [--folder <folder>]\nRename: rename <new-name> --folder <folder> [--check]\nInstance commands: --folder <instance folder>\nQueue check: queue check <queue-file> [--lanes <lanes-file>]\nQueue proposal: queue propose --lane <lane> --title <words> --brief-file <file> [--folder <instance folder>] [--cwd <task folder>]\nQueue rows: queue list | add <row.json | -> | move <row> --top | hold <row> | release <row> | drop <row>\nEnd a run early: run until <HH:MM> [--lane <lane>]\nAsk: ask --folder <instance folder> --to <instance name> [--id <ask id to retry>] --message <question>\nContact: contact --folder <instance folder> --kind needs-info|blocked|done --from <pane id> --text=<message>\nReply: reply --folder <instance folder> --id <ask id> --message <answer>\nWeek: week --folder <instance folder> [--at <ISO time>] [--started <ISO time>] [--week <percent used>] [--readings <tick file>] [--lane <lane>] [--json]\nSpend: usage record --folder <instance folder> --lane <integration lane> --id <provider event id> --amount <n> --unit <unit> --at <provider ISO time>\n', stderr: '' }
  result.stdout += runHelp
} else if (['commit', 'push', 'pr'].includes(args[0] ?? '')) {
  result = await taskGitCommand(args)
} else if (args[0] === 'note' || args[0] === 'questions') {
  const handle = args[0] === 'note' ? noteCommand : questionsCommand
  try {
    result = { code: 0, stdout: await handle(args.slice(1)), stderr: '' }
  } catch (error) { result = { code: 1, stdout: '', stderr: String(error) + '\n' } }
} else if (args[0] === 'schedule' && args[1] === 'stage') {
  const stageUsage = 'usage: positronic schedule stage --folder <instance folder> [--scheduler-dir <scheduler directory>] [--json]\n'
  try {
    const { values, positionals } = parseArgs({ args: args.slice(2), allowPositionals: true, options: { folder: { type: 'string' }, 'scheduler-dir': { type: 'string' }, json: { type: 'boolean' } } })
    if (positionals.length > 0 || !values.folder) result = { code: 1, stdout: '', stderr: stageUsage }
    else result = await scheduleStage(await readConfig(values.folder), values['scheduler-dir'] === undefined ? undefined : resolve(values['scheduler-dir']), undefined, undefined, undefined, undefined, values.json === true)
  } catch (error) { result = { code: 1, stdout: '', stderr: error instanceof TypeError && 'code' in error ? stageUsage : `${String(error)}\n` } }
} else if (args[0] === 'schedule' && ['check', 'run'].includes(args[1] ?? '')) {
  try {
    const run = await weeklyCommand(args.slice(1))
    result = typeof run === 'string' ? { code: 0, stdout: run, stderr: '' } : { ...run, stderr: '' }
  } catch (error) {
    result = { code: error instanceof ScheduleUsageError ? exitCode.badArguments : exitCode.refused, stdout: '', stderr: `${String(error)}\n` }
  }
} else if (args[0] === 'queue' && args[1] === 'check') {
  result = await queueCheck(args.slice(2))
} else if (args[0] === 'queue' && args[1] === 'propose') {
  result = await queuePropose(args.slice(2))
} else if (args[0] === 'queue') {
  result = await queueEditCommand(args.slice(1))
} else if (args[0] === 'run' && args[1] === 'until') {
  result = await runUntilCommand(args.slice(2))
} else if (args[0] === 'brief') {
  if (args[1] !== 'check') result = { code: 2, stdout: '', stderr: 'usage: positronic brief check <file> [--subject-is-time <reason>]\n' }
  else result = await briefCheck(args.slice(2))
} else if (args[0] === 'findings') {
  result = await findingsCommand(args.slice(1))
} else if (args[0] === 'collect' || args[0] === 'recall') {
  try {
    if (args[0] === 'recall' && args[1] === 'index' && args[2] === '--folder' && args[3]) {
      const { recallIndexCommand, runRecallIndex } = await import('./recall-index.js')
      const config = await readConfig(args[3])
      result = { code: 0, stdout: await runRecallIndex(config, homedir(), recallIndexCommand, process.env), stderr: '' }
    } else if (args[0] === 'recall' && args[1] === 'install') {
      const { configTomlFor, isRecallIndexConfig, installRecallJob, recallJobFiles, recallPlan, writeRecallSettings } = await import('./recall-index.js')
      const { stableNode } = await import('./stable-node.js')
      const installUsage = 'usage: positronic recall install --folder <folder> [--dry-run]'
      let values: { folder?: string; 'dry-run'?: boolean }
      try {
        const parsed = parseArgs({ args: args.slice(2), strict: true, allowPositionals: true, options: { folder: { type: 'string' }, 'dry-run': { type: 'boolean' } } })
        if (parsed.positionals.length > 0) throw new Error(`unexpected argument ${parsed.positionals[0]}`)
        values = parsed.values
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        const flag = /'(-[^' ]+)/.exec(message)?.[1]
        const unknown = error instanceof TypeError && 'code' in error && error.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION'
        throw new Error(`${flag === undefined ? message : `${unknown ? 'unknown option' : 'option needs a value:'} ${flag}`}; ${installUsage}`)
      }
      if (!values.folder) throw new Error(installUsage)
      const config = await readConfig(values.folder)
      if (!isRecallIndexConfig(config)) throw new Error('Recall indexing is not configured; fix: add recall.memex to positronic.config.json')
      if (process.platform !== 'darwin' && process.platform !== 'linux') throw new Error('Recall index scheduling is supported on macOS and Linux only')
      const node = await stableNode(process.execPath, process.env)
      if (values['dry-run']) {
        // Print what install would write; write nothing and call no scheduler.
        const files = recallJobFiles(config, homedir(), process.platform, node, resolve(process.argv[1]!))
        const sections = [[join(recallPlan(config, homedir())!.root, 'config.toml'), configTomlFor(config.recall.memex)], ...Object.entries(files)]
        result = { code: 0, stdout: `Recall install dry run; nothing written or loaded.\n${sections.map(([path, text]) => `--- ${path}\n${text}`).join('')}`, stderr: '' }
      } else {
        await writeRecallSettings(config, homedir())
        const paths = await installRecallJob(config, homedir(), process.platform, node, resolve(process.argv[1]!))
        result = { code: 0, stdout: `Recall index job installed: ${paths.join(', ')}\n`, stderr: '' }
      }
    } else if (args[0] === 'recall') {
      const { formatRecall, searchRecall } = await import('./recall.js')
      const folderAt = args.indexOf('--folder')
      if (folderAt < 0 || !args[folderAt + 1]) throw new Error('Specify --folder <instance folder>')
      const parsed: { json: boolean; limit: number; askId?: string } = { json: args.includes('--json'), limit: 12 }
      const rest = args.slice(1).filter((_arg, index) => index !== folderAt - 1 && index !== folderAt)
      const queryParts: string[] = []
      for (let index = 0; index < rest.length; index += 1) {
        const item = rest[index]!
        if (item === '--json') continue
        if (item === '--ask-id') {
          const value = rest[index + 1]
          if (value === undefined || value.startsWith('-') || value.trim() === '') throw new Error('usage: positronic recall --folder <folder> [--ask-id <incoming ask id>] <question> [--limit <n>] [--json]')
          parsed.askId = value
          index += 1
          continue
        }
        if (item === '--limit') {
          const value = Number(rest[index + 1])
          if (!Number.isInteger(value)) throw new Error('usage: positronic recall --folder <folder> <question> [--limit <n>] [--json]')
          parsed.limit = value
          index += 1
        } else if (item.startsWith('-')) throw new Error(`Unknown recall option ${item}`)
        else queryParts.push(item)
      }
      const query = queryParts.join(' ')
      const config = await readConfig(args[folderAt + 1]!)
      const roots = scopeRoots(config.scope, 'recall')
      if (!config.recall) throw new Error('Recall is off; fix: configure recall.memex and scope.recall explicitly')
      const home = homedir()
      if (parsed.askId === undefined && await hasOpenIncomingAsk(config.name, home, process.env)) {
        throw new Error('An incoming ask is open; use --ask-id for client-scoped recall')
      }
      const clientTag = parsed.askId === undefined
        ? undefined
        : await clientTagForAsk(config.name, config.folder, config.session, parsed.askId, home, process.env)
      const block = typeof config.recall === 'object' ? config.recall.memex : { root: roots[0]!, binary: undefined, modelCache: undefined }
      if (typeof config.recall === 'object') {
        const { recallPlan } = await import('./recall-index.js')
        recallPlan(config, homedir())
      }
      const clientScope = clientTag === undefined ? undefined : {
        tag: clientTag,
        clientTags: typeof config.recall === 'object' ? config.recall.memex.clientTags ?? {} : {},
        shared: typeof config.recall === 'object' ? config.recall.memex.shared ?? [] : [],
      }
      const hits = searchRecall({ root: roots[0]!, ...(block.binary === undefined ? {} : { binary: block.binary }), ...(block.modelCache === undefined ? {} : { modelCache: block.modelCache }), ...(typeof config.recall === 'object' ? { embeddings: config.recall.memex.embeddings } : {}) }, query, command, parsed.limit, roots[0]!, clientScope)
      result = { code: 0, stdout: formatRecall(query, hits, parsed.json), stderr: '' }
    } else {
      if (args[1] !== '--folder' || !args[2]) throw new Error('Specify --folder <instance folder>')
      const config = await readConfig(args[2])
      result = { code: 0, stdout: collect(config, command, process.env), stderr: '' }
    }
  } catch (error) { result = { code: 1, stdout: '', stderr: `${String(error)}\n` } }
} else if (args[0] === 'usage' && args[1] === 'record') {
  const recordUsage = 'usage: positronic usage record --folder <folder> --lane <integration lane> --id <provider event id> --amount <n> --unit <unit> --at <provider ISO time>'
  try {
    const { values, positionals } = parseArgs({
      args: args.slice(2),
      options: { folder: { type: 'string' }, lane: { type: 'string' }, id: { type: 'string' }, amount: { type: 'string' }, unit: { type: 'string' }, at: { type: 'string' } },
      allowPositionals: true,
    })
    const amount = values.amount?.trim() === '' ? Number.NaN : Number(values.amount)
    const at = Date.parse(values.at ?? '')
    if (positionals.length > 0 || !values.folder || !values.lane || !values.id || !values.unit || values.amount === undefined || !Number.isFinite(amount) || amount < 0 || !Number.isFinite(at)) throw new Error(recordUsage)
    const config = await readConfig(values.folder)
    await recordLaneSpend(config, { lane: values.lane, sourceEventId: values.id, amount, unit: values.unit, at })
    result = { code: 0, stdout: `Recorded ${amount} ${values.unit} against ${values.lane} for ${config.name}\n`, stderr: '' }
  } catch (error) { result = { code: 1, stdout: '', stderr: `${String(error)}\n` } }
} else if (args[0] === 'usage') {
  try {
    if (args[1] !== '--folder' || !args[2] || (args.length > 3 && args[3] !== '--json') || args.length > 4) {
      throw new Error('usage: positronic usage --folder <folder> [--json]')
    }
    const config = await readConfig(args[2])
    const pools = [...new Set([config.chat.harness, ...config.tasks.harnesses])]
    result = {
      code: 0,
      stdout: await usageCommand(dirname(controlDir(config.name, process.env)), pools, undefined, args[3] === '--json'),
      stderr: '',
    }
  } catch (error) { result = { code: 1, stdout: '', stderr: `${String(error)}\n` } }
} else if (args[0] === 'status') {
  const stop = new AbortController()
  if (args.includes('--follow')) for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => stop.abort())
  result = await status(args.slice(1), { signal: stop.signal, write: (text) => process.stdout.write(text) })
} else if (args[0] === 'pool-cap') {
  result = await poolCapCommand(args.slice(1))
} else if (args[0] === 'recap') {
  result = await recapCommand(args.slice(1))
} else if (args[0] === 'settle') {
  result = await settleCommand(args.slice(1))
} else if (args[0] === 'remind') {
  result = await remindCommand(args.slice(1))
} else if (args[0] === 'week') {
  result = await week(args.slice(1))
} else if (args[0] === 'capabilities') {
  try {
    if (args.length !== 3 || args[1] !== '--folder') throw new Error('usage: positronic capabilities --folder <folder>')
    await writeCapabilities(await readConfig(args[2]!), homedir(), process.env)
    result = { code: 0, stdout: 'Capabilities refreshed.\n', stderr: '' }
  } catch (error) { result = { code: 1, stdout: '', stderr: `${String(error)}\n` } }
} else if (adopting) {
  let parsed: { values: { backup?: string; 'dry-run'?: boolean; 'path-map'?: string }; positionals: string[] } | undefined
  try {
    parsed = parseArgs({ args: args.slice(2), allowPositionals: true, options: { backup: { type: 'string' }, 'path-map': { type: 'string' }, 'dry-run': { type: 'boolean' } } })
  } catch { parsed = undefined }
  const folder = parsed?.positionals.length === 1 ? parsed.positionals[0] : undefined
  if (!folder || !parsed?.values.backup) {
    result = { code: 1, stdout: '', stderr: adoptUsage }
  } else try {
    let pathMap: LegacyPathMap | undefined
    if (parsed.values['path-map'] !== undefined) {
      const text = await readText(parsed.values['path-map']).catch(() => {
        throw new Error('path-map: cannot read the supplied file; fix: provide a readable JSON file')
      })
      if (text === null) throw new Error('path-map: cannot read the supplied file; fix: provide a readable JSON file')
      let raw: unknown
      try { raw = JSON.parse(text) as unknown } catch { throw new Error('path-map: invalid JSON; fix: use {"roots":[{"from":"...","to":"/..."}],"exclude":[]}') }
      pathMap = parseLegacyPathMap(raw)
    }
    const packaged = releaseRoot()
    const manifest = JSON.parse((await readMetadata([packaged], join(packaged, 'package.json')))!) as { version: string }
    const adopted = await adopt(folder, manifest.version, { dryRun: parsed.values['dry-run'] === true, backup: parsed.values.backup, ...(pathMap === undefined ? {} : { pathMap }) })
    result = { code: 0, stdout: adopted.output, stderr: '' }
  } catch (error) { result = { code: 1, stdout: '', stderr: `${String(error)}\n` } }
} else if (args[0] === 'first-wake') {
  try {
    if (args.length !== 3 || args[1] !== '--folder') throw new Error('usage: positronic first-wake --folder <folder>')
    result = { code: 0, stdout: await finishFirstWake(await readConfig(args[2]!), homedir(), command), stderr: '' }
  } catch (error) { result = { code: 1, stdout: '', stderr: `${String(error)}\n` } }
} else if (args[0] === 'handoff' || args[0] === 'handoffs') {
  try {
    const folder = args[args.indexOf('--folder') + 1]
    if (!args.includes('--folder') || !folder) throw new Error('Specify --folder <instance folder>')
    const config = await readConfig(folder)
    result = await handoffCommand(args, config, harness => ({ harness: handoffHarness(config, harness), reportBack: herdrChat(config, command) }))
  } catch (error) { result = { code: 1, stdout: '', stderr: `${String(error)}\n` } }
} else if (args[0] === 'contact') {
  result = await contactCommand(args.slice(1))
} else if (args[0] === 'ask' || args[0] === 'reply') {
  result = await askCommand(args[0], args.slice(1))
} else if (args[0] === 'doctor') {
  const index = args.indexOf('--folder')
  result = await doctor(index >= 0 ? args[index + 1] ?? process.cwd() : process.cwd())
} else if (args[0] === 'run') {
  if (args[1] === 'end') result = await settleCommand(args.slice(2), process.env, Date.now, true)
  else result = await runCheckCommand(args.slice(1))
} else if (args[0] === 'budgets') {
  try {
    if (args.length !== 3 || args[1] !== '--folder' || !args[2]) throw new Error('usage: positronic budgets --folder <folder>')
    const config = await readConfig(args[2])
    const now = Date.now()
    const { codexAccount, pools } = await readPoolViews(config, now)
    const legacy = config.pools !== undefined && config.integrations?.some(lane => {
      const budget = config.pools?.[lane.name]?.budget
      return budget?.shape !== 'window' && !(budget?.shape === 'metered' && budget.reader !== undefined)
    }) ? (await readInstanceStatus(args[2])).poolReadings : undefined
    const snapshot = config.pools === undefined || legacy === undefined || Object.keys(legacy).length === 0
      ? undefined : { pools: config.pools, readings: legacy }
    const budget = renderBudgets(config, now, snapshot, await instanceLaneSpend(config, now), pools)
    result = { code: 0, stdout: budget + (codexAccount === undefined ? '' : `${codexAccountLine(codexAccount)}\n`), stderr: '' }
  } catch (error) { result = { code: 1, stdout: '', stderr: `${String(error)}\n` } }
} else if (args[0] === 'init') {
  const lines = createInterface({ input: process.stdin, terminal: false })
  const answers = lines[Symbol.asyncIterator]()
  result = await init(args.slice(1), async question => {
    process.stdout.write(question)
    const next = await answers.next()
    if (next.done) throw new Error('Install input ended before five answers')
    return next.value
  })
  lines.close()
} else if (args[0] === 'wake') {
  const folder = args.indexOf('--folder'), lane = args.indexOf('--lane')
  if (args.length !== 5 || folder < 0 || lane < 0 || !args[folder + 1] || !args[lane + 1] ||
      args[folder + 1]!.startsWith('--') || args[lane + 1]!.startsWith('--')) {
    result = { code: exitCode.badArguments, stdout: '', stderr: 'usage: positronic wake --folder <folder> --lane <lane>\n' }
  } else {
    try {
      result = { ...await wakeResult(args[folder + 1]!, args[lane + 1]!), stderr: '' }
    } catch (error) {
      result = { code: exitCode.refused, stdout: '', stderr: `${String(error)}\n` }
    }
  }
} else if (['schedule', 'lane'].includes(args[0] ?? '')) {
  try {
    const folderIndex = args.indexOf('--folder')
    const folder = args[folderIndex + 1]
    if (folderIndex < 0 || !folder) throw new Error('Specify --folder <instance folder>')
    const stdout = args[0] === 'schedule' ? await scheduleForFolder(folder) : await laneCommand(folder, args[1] ?? '', args[2] ?? '', command, args.includes('--force'))
    result = { code: 0, stdout, stderr: '' }
  } catch (error) { result = { code: 1, stdout: '', stderr: `${String(error)}\n` } }
} else if (args[0] === 'rename') {
  result = await renameCommand(args.slice(1))
} else if (args[0] === 'upgrade') {
  try {
    // --keep-jobs is for the release check in a scheduled start, which runs inside a lane job.
    if (args[1] !== '--folder' || !args[2] || (args.length > 3 && args[3] !== '--apply') || (args.length > 4 && args[4] !== '--keep-jobs') || args.length > 5) throw new Error('usage: positronic upgrade --folder <folder> [--apply [--keep-jobs]]')
    result = await upgrade(args[2], homedir(), process.env, args[3] === '--apply', undefined, undefined, args[4] === '--keep-jobs' ? 'keep' : 'load')
  } catch (error) { result = { code: 1, stdout: '', stderr: `${String(error)}\n` } }
} else if (args[0] === 'start') {
  try {
    if (args.length !== 3 || args[1] !== '--folder') throw new Error('usage: positronic start --folder <folder>')
    const config = await readConfig(args[2]!)
    await startChat(config)
    await startRunPane(config)
    result = { code: 0, stdout: nextStep(config, cliInvocation()), stderr: '' }
  } catch (error) { result = { code: 1, stdout: '', stderr: `${String(error)}\n` } }
} else if (args[0] === 'supervise') result = await supervise(args.slice(1))
else result = await run(args, process.env)
process.stdout.write(result.stdout)
process.stderr.write(result.stderr)
process.exitCode = result.code
