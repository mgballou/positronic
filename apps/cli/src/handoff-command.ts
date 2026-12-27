/**
 * `positronic handoff` and `positronic handoffs`: the engine's
 * handoff lifecycle on the command line. The harness and the chat are ports,
 * so a test drives the whole flow with fakes and an instance needs no script.
 *
 * Records live in `$XDG_STATE_HOME/positronic/<name>/work/handoffs/<id>.json`;
 * its sentinel lives in the same instance's canonical state directory. A handoff spends the integration lane that pays
 * for its harness, and reports back to the instance's chat role. Started with
 * `--row`, it takes a queued row's name, and the run leaves that row to it.
 */

import { mkdir, readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

import { machineLocks } from '@positronic/locks'
import { ControlFileSchema, ProducedSchema } from '@positronic/records'
import {
  abandon, chatAddress, deliverReports, finish, handoffId, handoffRecords, HandoffHarnessFailed, resume, retry,
  startHandoff, stopAt, handoffWorktreePath,
  handoffChainRecords, newHandoffChain,
  readMetadata, readText, repository, sentinelPathFor,
} from '@positronic/runtime'
import { herdrSession, runHerdr } from '@positronic/runtime'
import type { HandoffChain, HandoffHarness, HandoffPorts, HandoffRecord, HandoffReportBack, HandoffResult, IntegrationLanePool } from '@positronic/runtime'

import { mapAdoptedRow, pendingLane } from './adopted-row.js'
import { readQueueFolder } from './adopt-queues.js'
import { command, type Command } from './command.js'
import { handoffChainPath, handoffChainsDir, nextHandoffAsk, withHandoffChainLock } from './handoff-chain.js'
import { stateDir, type Result } from './control.js'
import type { InstallConfig } from './install-config.js'
import { recordLaneSpend } from './lane-spend.js'
import { cliInvocation, repairCommand } from './repair-command.js'

/** Ports for the harness a handoff runs on. */
export type PortsFor = (harness: string) => HandoffPorts

const gitCommand = (program: string, args: string[]): string =>
  command(program, args, undefined, { ...process.env, LC_ALL: 'C' })

export const handoffUsage = (): string => [
  'usage: positronic handoff <repo> --ask <text> [--stop-after <stop>]... [--harness <h>] [--lane <lane>] [--model <m>] [--row <queue row>] --folder <folder>',
  '       positronic handoff stop <id> --at <stop> --folder <folder>',
  '       positronic handoff resume <id> --reply <text> --folder <folder>',
  '       positronic handoff finish <id> --outcome <text> [--next <text>] [--produced <json list>] [--spent <amount> [--unit <unit>]] --folder <folder>',
  '       positronic handoff retry|abandon|deliver <id> --folder <folder>',
  '       positronic handoff chain start --file <chain.json> --folder <folder>',
  '       positronic handoff chain status <chain-id> --folder <folder>',
  '       positronic handoff chain resume <chain-id> [--retry-report | --confirm-start] --folder <folder>',
  '       positronic handoffs --folder <folder>',
  'A repo named like a step is written with its path, as ./stop.',
].join('\n')

const STEPS = ['stop', 'resume', 'finish', 'retry', 'abandon', 'deliver'] as const
type Step = (typeof STEPS)[number]
const isStep = (word: string): word is Step => (STEPS as readonly string[]).includes(word)

const OPTIONS = {
  folder: { type: 'string' }, ask: { type: 'string' }, 'stop-after': { type: 'string', multiple: true },
  harness: { type: 'string' }, lane: { type: 'string' }, model: { type: 'string' }, at: { type: 'string' },
  reply: { type: 'string' }, outcome: { type: 'string' }, next: { type: 'string' }, produced: { type: 'string' },
  file: { type: 'string' }, 'retry-report': { type: 'boolean' }, 'confirm-start': { type: 'boolean' },
  row: { type: 'string' }, spent: { type: 'string' }, unit: { type: 'string' },
} as const
type Values = ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>['values']

/** A command line that is wrong, as opposed to a step the engine refused. */
class Usage extends Error {}

const need = (value: string | undefined, flag: string): string => {
  if (value === undefined || value === '') throw new Usage(`${flag} is required`)
  return value
}

export const handoffsDir = (config: InstallConfig): string => join(stateDir(config.name, process.env), 'work', 'handoffs')

const recordPath = (config: InstallConfig, id: string): string => {
  if (!/^[a-z][a-z0-9_-]{0,31}$/.test(id)) throw new Usage(`${id} is not a handoff id`)
  return join(handoffsDir(config), `${id}.json`)
}

/** Run one `handoff` or `handoffs` command line, starting at the command word. */
export const handoffCommand = async (argv: readonly string[], config: InstallConfig, portsFor: PortsFor): Promise<Result> => {
  try {
    let parsed: { values: Values; positionals: string[] }
    try {
      parsed = parseArgs({ args: [...argv], allowPositionals: true, options: OPTIONS })
    } catch (thrown: unknown) {
      throw new Usage(thrown instanceof Error ? thrown.message : String(thrown))
    }
    const [command, first, ...rest] = parsed.positionals
    if ((parsed.values['retry-report'] || parsed.values['confirm-start'])
      && (command !== 'handoff' || first !== 'chain' || rest[0] !== 'resume')) {
      throw new Usage('--retry-report and --confirm-start are only valid with handoff chain resume')
    }
    if (parsed.values.row !== undefined && (command !== 'handoff' || first === 'chain' || isStep(first ?? ''))) {
      throw new Usage('--row is only valid when starting a handoff')
    }
    if ((parsed.values.spent !== undefined && first !== 'finish') || (parsed.values.unit !== undefined && parsed.values.spent === undefined)) {
      throw new Usage('--spent belongs to handoff finish, and --unit to --spent')
    }
    if (command === 'handoff' && first === 'chain') {
      return done(await chainCommand(rest, parsed.values, config, portsFor))
    }
    if (command === 'handoffs') {
      if (first !== undefined) throw new Usage(`unexpected argument ${first}`)
      return done(await list(config))
    }
    if (first === undefined) throw new Usage('name a repo or a handoff step')
    if (!isStep(first)) {
      if (rest.length > 0) throw new Usage(`unexpected argument ${rest[0] ?? ''}`)
      const row = parsed.values.row
      if (row !== undefined) {
        recordPath(config, row)
        await requireQueuedRow(config, row)
        return done(await withHandoffLock(config, row, () =>
          start(first, parsed.values, config, portsFor, row, undefined, true)))
      }
      return done(await start(first, parsed.values, config, portsFor))
    }
    const [id, ...extra] = rest
    if (id === undefined || extra.length > 0) throw new Usage(`${first} takes one handoff id`)
    return done(await step(first, recordPath(config, id), parsed.values, config, portsFor))
  } catch (thrown: unknown) {
    return refused(thrown, config)
  }
}

const done = (stdout: string): Result => ({ code: 0, stdout, stderr: '' })

const refused = (thrown: unknown, config: InstallConfig): Result => {
  if (thrown instanceof Usage) return { code: 2, stdout: '', stderr: `positronic: ${thrown.message}\n${handoffUsage()}\n` }
  const message = thrown instanceof Error ? thrown.message : String(thrown)
  const retryLine = thrown instanceof HandoffHarnessFailed
    ? `Retry: ${repairCommand(config, `handoff retry ${thrown.record.id}`, undefined, cliInvocation())}\n`
    : ''
  return { code: 1, stdout: '', stderr: `${message}\n${retryLine}` }
}

/**
 * How many adds of `row` the control inbox leaves standing. The daemon reads the files in name order and a drop
 * takes the row out of its own run only, so a drop cancels the adds before it that name the same run.
 */
async function inboxAdds(config: InstallConfig, row: string): Promise<number> {
  const control = join(stateDir(config.name, process.env), 'control')
  const inbox = await readdir(control, { withFileTypes: true }).catch((error: unknown) => {
    if ((error as { code?: unknown }).code === 'ENOENT') return []
    throw error
  })
  const adds = new Map<string, number>()
  for (const name of inbox.filter((file) => file.isFile() && file.name.endsWith('.json')).map((file) => file.name).sort()) {
    const text = await readText(join(control, name))
    if (text === null) continue
    let raw: unknown
    try { raw = JSON.parse(text) as unknown } catch { continue }
    const parsed = ControlFileSchema.safeParse(raw)
    if (!parsed.success) continue
    const edit = parsed.data
    if (edit.kind === 'add' && edit.task.id === row) adds.set(edit.runId, (adds.get(edit.runId) ?? 0) + 1)
    if (edit.kind === 'drop' && edit.task === row) adds.delete(edit.runId)
  }
  return [...adds.values()].reduce((total, count) => total + count, 0)
}

async function requireQueuedRow(config: InstallConfig, row: string): Promise<void> {
  const lanes = new Set(config.lanes.filter((lane) => lane.on).map((lane) => lane.name))
  const context = { folder: config.folder, home: homedir(), done: new Set<string>() }
  let matches = 0
  let invalid: string | undefined
  for (const lane of new Set([...lanes, 'pending'])) {
    for (const file of await readQueueFolder(config.folder, lane)) {
      if ('unreadable' in file) continue
      for (const item of file.items) {
        if (typeof item !== 'object' || item === null || !('name' in item) || item.name !== row) continue
        const destination = lane === 'pending' ? pendingLane(item) : null
        if (destination !== null && !lanes.has(destination)) continue
        matches += 1
        const mapped = mapAdoptedRow(item, context)
        if ('why' in mapped) invalid = mapped.why
      }
    }
  }
  matches += await inboxAdds(config, row)
  if (matches === 0) throw new Usage(`no queue holds ${row}`)
  if (matches > 1) throw new Usage(`row ${row} is ambiguous: multiple queue entries hold that name`)
  if (invalid !== undefined) throw new Usage(`invalid queued row ${row}: ${invalid}`)
}

const start = async (
  repo: string,
  values: Values,
  config: InstallConfig,
  portsFor: PortsFor,
  fixedId?: string,
  askOverride?: string,
  queuedRow = false,
): Promise<string> => {
  const harness = values.harness ?? config.tasks.harnesses[0] ?? config.chat.harness
  if (!(config.tasks.harnesses as readonly string[]).includes(harness)) {
    throw new Usage(`${harness} is not a task harness of ${config.name}; choose ${config.tasks.harnesses.join(', ')}`)
  }
  const ask = askOverride ?? need(values.ask, '--ask')
  const lane = laneFor(config, harness, values.lane)
  const id = fixedId ?? handoffId()
  const path = recordPath(config, id)
  const previous = queuedRow ? await handoffRecords.read(path) : null
  const replacing = previous?.state === 'stopped'
  if (previous !== null) {
    if (!replacing || await chainForHandoff(config, id) !== null) throw new Error(`Handoff ${id} already exists`)
    const previousHarness = portsFor(previous.harness).harness
    if (previousHarness.hasSession === undefined || await previousHarness.hasSession(id)) {
      throw new Error(`Cannot confirm the previous agent for ${id} is gone`)
    }
    if (await repository('sentinel').read(sentinelPathFor(stateDir(config.name, process.env), id)) !== null) {
      throw new Error(`Row ${id} already has a completion sentinel`)
    }
  }
  await mkdir(handoffsDir(config), { recursive: true })
  // Resolve the optional display path before startHandoff persists a record.
  // A harness test double can start successfully for a non-Git folder; in that
  // case there is no worktree path to print, but the saved start must still be
  // reported as successful.
  const worktreePath = await handoffWorktreePath(
    stateDir(config.name, process.env), config.name, resolve(repo), id, gitCommand,
  ).catch((thrown: unknown) => {
    const message = thrown instanceof Error ? thrown.message : String(thrown)
    const stderr = typeof thrown === 'object' && thrown !== null && 'stderr' in thrown
      ? String(thrown.stderr ?? '')
      : ''
    if (`${message}\n${stderr}`.includes('not a git repository')) return null
    throw thrown
  })
  const { record } = await startHandoff({
    id,
    recordPath: path,
    ...(replacing ? { replaceStopped: true } : {}),
    repo: resolve(repo),
    harness,
    ask,
    stops: values['stop-after'] ?? [],
    returnAddress: chatAddress(config.name),
    integrationLane: lane,
    model: values.model === undefined
      ? { requested: null, resolved: null, resolution: 'unresolved' }
      : { requested: values.model, resolved: null, resolution: 'explicit' },
    pool: await poolFor(config, lane),
  }, portsFor(harness))
  if (record.handoff.readiness === 'blocked') throw new HandoffHarnessFailed(record)
  const readiness = record.handoff.readiness === 'unverified' ? ', readiness unverified' : ''
  const worktree = worktreePath === null ? '' : `, worktree ${worktreePath}`
  return `${record.id} ${record.state} in ${record.repo} on ${harness}, session ${record.handoff.sessionId ?? 'none'}${readiness}${worktree}\n`
}

const chainsDir = (config: InstallConfig): string => handoffChainsDir(config, process.env)
const chainPath = (config: InstallConfig, id: string): string => handoffChainPath(config, id, process.env)

const loadChain = async (config: InstallConfig, id: string): Promise<HandoffChain> => {
  const path = chainPath(config, id)
  const chain = await handoffChainRecords.read(path)
  if (chain === null) throw new Error(`No handoff chain at ${path}`)
  return chain
}

const saveChain = async (config: InstallConfig, chain: HandoffChain): Promise<void> =>
  handoffChainRecords.write(chainPath(config, chain.id), chain)

const chainCommand = async (
  args: readonly string[], values: Values, config: InstallConfig, portsFor: PortsFor,
): Promise<string> => {
  const [action, id, ...extra] = args
  if (action === 'start') {
    if (id !== undefined || extra.length > 0) throw new Usage('chain start takes --file <chain.json>')
    return startChainFromFile(need(values.file, '--file'), config, portsFor)
  }
  if (id === undefined || extra.length > 0) throw new Usage(`chain ${action ?? ''} takes one chain id`)
  if (action === 'status') {
    const chain = await loadChain(config, id)
    const current = chain.steps[chain.current]
    const report = finalReportStatus(chain)
    return `${chain.id} ${chain.status} step ${chain.current + 1}/${chain.steps.length}${current === undefined ? '' : ` ${current.id} ${current.state}`}${report}\n`
  }
  if (action !== 'resume') throw new Usage('chain action must be start, status, or resume')
  if (values['retry-report'] && values['confirm-start']) throw new Usage('Choose either --retry-report or --confirm-start')
  return withHandoffChainLock(config, id, process.env, () => resumeChain(config, id, portsFor, values))
}

const finalReportStatus = ({ finalReport }: HandoffChain): string => {
  if (finalReport === null || finalReport.deliveredAt !== null) return ''
  return finalReport.attempts === 0 ? ' final-report-pending' : ' final-report-unconfirmed'
}

const resumeChain = async (config: InstallConfig, id: string, portsFor: PortsFor, values: Values): Promise<string> => {
  const chain = await loadChain(config, id)
  if (values['confirm-start']) {
    await confirmChainStart(config, chain, portsFor)
    return `${id} running\n`
  }
  if (chain.status === 'done') {
    await deliverFinalChainReport(config, chain, portsFor, values['retry-report'])
    return `${id} done\n`
  }
  if (values['retry-report']) throw new Usage('--retry-report requires a completed chain')
  if (chain.status === 'stopped') throw new Error('Cannot resume a stopped chain')
  const current = chain.steps[chain.current]
  if (chain.status === 'paused') {
    if (current?.state === 'paused' || current?.state === 'start-unconfirmed') {
      const handoff = await handoffRecords.read(recordPath(config, current.id))
      if (handoff?.state !== 'working') {
        if (current.state === 'start-unconfirmed') throw unconfirmedStart(current.id)
        throw new Error(`Resolve paused handoff ${current.id} before resuming the chain`)
      }
      await saveChain(config, {
        ...chain, status: 'running',
        steps: chain.steps.map((item, index) => index === chain.current ? { ...current, state: 'running', error: null } : item),
      })
    } else {
      await saveChain(config, { ...chain, status: 'running' })
    }
  }
  if (current?.state === 'finishing') await finishAndAdvance(config, id, portsFor)
  else await launchChainStep(config, id, portsFor)
  return `${id} ${(await loadChain(config, id)).status}\n`
}

const unconfirmedStart = (id: string): Error => new Error(
  `Start of handoff ${id} is unconfirmed. Check Herdr for the ask in the named session. Use chain resume --confirm-start if it arrived, or handoff retry if the session is absent.`,
)

const confirmChainStart = async (config: InstallConfig, chain: HandoffChain, portsFor: PortsFor): Promise<void> => {
  const current = chain.steps[chain.current]
  if (current === undefined || (current.state !== 'starting' && current.state !== 'start-unconfirmed')) {
    throw new Usage('--confirm-start requires an interrupted step start')
  }
  const path = recordPath(config, current.id)
  const record = await handoffRecords.read(path)
  if (record?.state !== 'queued' || !await portsFor(current.harness).harness.hasSession?.(current.id)) {
    throw new Error(`Cannot confirm start of handoff ${current.id} without a queued record and an existing named Herdr session`)
  }
  const running: HandoffRecord = {
    ...record, state: 'working', startedAt: new Date().toISOString(),
    handoff: { ...record.handoff, sessionId: current.id, readiness: 'unverified', failure: null },
  }
  await handoffRecords.write(path, running)
  await updateChainHandoff(config, chain, 'resume', running)
}

const startChainFromFile = async (file: string, config: InstallConfig, portsFor: PortsFor): Promise<string> => {
  let input: unknown
  try {
    const text = await readMetadata([dirname(resolve(file))], resolve(file))
    if (text === null) throw new Error('file does not exist')
    input = JSON.parse(text)
  } catch (thrown: unknown) {
    throw new Usage(`cannot read chain file ${file}: ${thrown instanceof Error ? thrown.message : String(thrown)}`)
  }
  if (typeof input !== 'object' || input === null || !('steps' in input) || !Array.isArray(input.steps) || input.steps.length === 0) {
    throw new Usage('chain file needs a nonempty steps array')
  }
  const steps = input.steps.map((raw: unknown, index: number) => chainStepFromInput(raw, index, config))
  const chain = newHandoffChain(steps)
  await withHandoffChainLock(config, chain.id, process.env, async () => {
    if (!(await handoffChainRecords.create(chainPath(config, chain.id), chain))) throw new Error(`Handoff chain ${chain.id} already exists`)
    await launchChainStep(config, chain.id, portsFor)
  })
  return `Started handoff chain ${chain.id} with ${String(chain.steps.length)} steps.\n`
}

const chainStepFromInput = (raw: unknown, index: number, config: InstallConfig) => {
  if (typeof raw !== 'object' || raw === null || !('repo' in raw) || !('ask' in raw)
    || typeof raw.repo !== 'string' || raw.repo.trim() === '' || typeof raw.ask !== 'string' || raw.ask.trim() === '') {
    throw new Usage(`chain step ${index + 1} needs repo and ask strings`)
  }
  const allowed = new Set(['repo', 'ask', 'harness', 'lane', 'model', 'stops'])
  const unknown = Object.keys(raw).filter((key) => !allowed.has(key))
  if (unknown.length > 0) throw new Usage(`chain step ${index + 1} has unknown field(s): ${unknown.join(', ')}`)
  const fields = raw as Record<string, unknown>
  for (const key of ['harness', 'lane', 'model'] as const) {
    if (key in fields && (typeof fields[key] !== 'string' || fields[key].trim() === '')) {
      throw new Usage(`chain step ${index + 1} ${key} must be a nonempty string`)
    }
  }
  const harness = typeof fields['harness'] === 'string' ? fields['harness'] : config.tasks.harnesses[0] ?? config.chat.harness
  if (!(config.tasks.harnesses as readonly string[]).includes(harness)) throw new Usage(`${harness} is not a task harness of ${config.name}`)
  const stops = fields['stops'] ?? []
  if (!Array.isArray(stops) || stops.some((stop) => typeof stop !== 'string' || stop.trim() === '')) {
    throw new Usage(`chain step ${index + 1} stops must be strings`)
  }
  const lane = typeof fields['lane'] === 'string' ? fields['lane'] : null
  const model = typeof fields['model'] === 'string' ? fields['model'] : null
  return { repo: resolve(raw.repo), ask: raw.ask, harness, lane, model, stops }
}

const launchChainStep = async (config: InstallConfig, id: string, portsFor: PortsFor): Promise<void> => {
  let chain = await loadChain(config, id)
  if (chain.status !== 'running' || chain.steps[chain.current] === undefined) return
  let step = chain.steps[chain.current]!
  if (step.state === 'running') return
  if (step.state !== 'pending' && step.state !== 'starting' && step.state !== 'start-failed') return
  if (step.state !== 'starting') {
    step = { ...step, state: 'starting', error: null }
    chain = { ...chain, steps: chain.steps.map((candidate, index) => index === chain.current ? step : candidate) }
    await saveChain(config, chain)
  }
  const path = recordPath(config, step.id)
  const existing = await handoffRecords.read(path)
  if (existing?.state === 'queued') {
    const error = unconfirmedStart(step.id)
    const steps = chain.steps.map((item, index) => index === chain.current
      ? { ...item, state: 'start-unconfirmed' as const, error: error.message } : item)
    await saveChain(config, { ...chain, status: 'paused', steps })
    throw error
  }
  try {
    if (existing?.state === 'working') {
      step = { ...step, state: 'running', error: null }
      chain = { ...chain, steps: chain.steps.map((candidate, index) => index === chain.current ? step : candidate) }
      await saveChain(config, chain)
      return
    }
    if (existing?.state === 'needs-person' && existing.handoff.failure?.operation === 'start') {
      const retried = await retryChainHandoff(path, existing, portsFor(step.harness))
      if (retried.handoff.failure !== null) throw new HandoffHarnessFailed(retried)
    } else if (existing !== null) {
      throw new Error(`Handoff ${step.id} already exists in state ${existing.state}`)
    } else {
      const ask = nextHandoffAsk(step, chain.steps[chain.current - 1])
      const values = {
        ask: step.ask, harness: step.harness, lane: step.lane ?? undefined, model: step.model ?? undefined,
        'stop-after': [...step.stops],
      } as Values
      await start(step.repo, values, config, portsFor, step.id, ask)
    }
    chain = await loadChain(config, id)
    step = chain.steps[chain.current]!
    step = { ...step, state: 'running', error: null }
    chain = { ...chain, status: 'running', steps: chain.steps.map((candidate, index) => index === chain.current ? step : candidate) }
    await saveChain(config, chain)
  } catch (thrown: unknown) {
    chain = await loadChain(config, id)
    step = chain.steps[chain.current]!
    const error = thrown instanceof Error ? thrown.message : String(thrown)
    step = { ...step, state: 'start-failed', error }
    chain = { ...chain, status: 'paused', steps: chain.steps.map((candidate, index) => index === chain.current ? step : candidate) }
    await saveChain(config, chain)
    const message = `Handoff chain ${id} paused at ${step.id}: ${error}`
    // The runtime already records and delivers failures that reached its handoff record.
    const delivery = thrown instanceof HandoffHarnessFailed ? ''
      : await notifyChainLaunchFailure(config, portsFor(step.harness).reportBack, message)
    const resumeCommand = repairCommand(config, `handoff chain resume ${id}`, undefined, cliInvocation())
    throw new Error(`${message}${delivery}\nResume: ${resumeCommand}`, { cause: thrown })
  }
}

const notifyChainLaunchFailure = async (config: InstallConfig, reportBack: HandoffReportBack, message: string): Promise<string> => {
  try {
    const pane = await reportBack.resolver.resolve('chat', config.name)
    if (pane === null) return '\nThe chat pane was unavailable. The error is saved on the chain.'
    await reportBack.deliver(pane, message)
    return ''
  } catch (thrown: unknown) {
    const error = thrown instanceof Error ? thrown.message : String(thrown)
    return `\nCould not notify the chat pane: ${error}`
  }
}

const chainForHandoff = async (config: InstallConfig, handoffIdValue: string): Promise<HandoffChain | null> => {
  const names = await readdir(chainsDir(config)).catch((thrown: unknown) => {
    if ((thrown as { code?: unknown }).code === 'ENOENT') return []
    throw thrown
  })
  for (const name of names.filter((entry) => entry.endsWith('.json'))) {
    const chain = await handoffChainRecords.read(join(chainsDir(config), name))
    if (chain?.steps.some((step) => step.id === handoffIdValue)) return chain
  }
  return null
}

const finishAndAdvance = async (config: InstallConfig, id: string, portsFor: PortsFor): Promise<void> => {
  let chain = await loadChain(config, id)
  const index = chain.current
  const step = chain.steps[index]
  if (step === undefined || step.result === null) throw new Error(`Chain ${id} has no saved result for its current step`)
  const handoffPath = recordPath(config, step.id)
  const handoff = await handoffRecords.read(handoffPath)
  if (handoff === null) throw new Error(`No handoff record at ${handoffPath}`)
  await finish(handoffPath, step.result, portsFor(handoff.harness), stateDir(config.name, process.env), { report: false })
  if (step.state !== 'done') {
    const nextIndex = index + 1
    const steps = chain.steps.map((candidate, candidateIndex) => candidateIndex === index
      ? { ...candidate, state: 'done' as const, error: null }
      : candidateIndex === nextIndex ? { ...candidate, state: 'starting' as const } : candidate)
    chain = nextIndex === steps.length
      ? { ...chain, status: 'done', steps, finalReport: { deliveredAt: null, attempts: 0 } }
      : { ...chain, current: nextIndex, status: 'running', steps }
    await saveChain(config, chain)
  }
  if (chain.status === 'done') await deliverFinalChainReport(config, chain, portsFor)
  else await launchChainStep(config, id, portsFor)
}

const deliverFinalChainReport = async (
  config: InstallConfig, chain: HandoffChain, portsFor: PortsFor, retryUnconfirmed = false,
): Promise<void> => {
  const report = chain.finalReport
  if (report === null || report.deliveredAt !== null) return
  if (report.attempts > 0 && !retryUnconfirmed) {
    throw new Error(`Chain ${chain.id} final report delivery is unconfirmed. Check the chat for that chain ID; use chain resume --retry-report only if it is missing.`)
  }
  const final = chain.steps.at(-1)
  if (final?.result === null || final === undefined) throw new Error(`Chain ${chain.id} has no final result`)
  const reportBack = portsFor(final.harness).reportBack
  const pane = await reportBack.resolver.resolve('chat', config.name)
  if (pane === null) return
  // Herdr has no idempotent submission key. Persist the claim before sending;
  // an interrupted send stays unconfirmed until the operator checks the chat.
  const attempts = report.attempts + 1
  await saveChain(config, { ...chain, finalReport: { deliveredAt: null, attempts } })
  await reportBack.deliver(pane, `Handoff chain ${chain.id} finished: ${final.result.outcome}`)
  await saveChain(config, { ...chain, finalReport: { deliveredAt: new Date().toISOString(), attempts } })
}

/** The integration lane that pays for `harness`: named, configured, or the instance default. */
const laneFor = (config: InstallConfig, harness: string, requested: string | undefined): string => {
  const lanes = config.integrations ?? [{ name: `${config.name}-${harness}`, harness }]
  const paying = lanes.filter((lane) => lane.harness === harness)
  const lane = requested === undefined ? paying[0] : paying.find((candidate) => candidate.name === requested)
  if (lane === undefined) {
    throw new Usage(requested === undefined
      ? `no integration lane pays for ${harness}; add one to integrations`
      : `${requested} is not an integration lane for ${harness}`)
  }
  return lane.name
}

/**
 * The lane's pool, holding every handoff it already admitted. The install
 * config names no lane budget yet, so the pool has none.
 */
const poolFor = async (config: InstallConfig, lane: string): Promise<IntegrationLanePool> => ({
  lane,
  budgetDollars: null,
  records: (await readAll(config)).filter((record) => record.integrationLane === lane),
})

async function withHandoffLock<T>(config: InstallConfig, id: string, operation: () => Promise<T>): Promise<T> {
  const locks = machineLocks({ instance: config.name, root: join(handoffsDir(config), '.locks') })
  const acquired = await locks.acquire({ kind: 'resource', resource: id }, { wait: 120_000 })
  if (acquired.kind === 'busy') throw new Error(`Handoff ${id} is busy`)
  try {
    return await operation()
  } finally {
    await acquired.lock.release()
  }
}

const step = async (name: Step, path: string, values: Values, config: InstallConfig, portsFor: PortsFor): Promise<string> => {
  const id = basename(path, '.json')
  const owner = await chainForHandoff(config, id)
  if (owner === null) return withHandoffLock(config, id, () => stepHandoff(name, path, values, config, portsFor, null))
  return withHandoffChainLock(config, owner.id, process.env, async () =>
    stepHandoff(name, path, values, config, portsFor, await loadChain(config, owner.id)))
}

const resultFrom = (values: Values): HandoffResult => ({
  outcome: need(values.outcome, '--outcome'),
  next: values.next ?? null,
  produced: values.produced === undefined ? [] : ProducedSchema.array().parse(JSON.parse(values.produced)),
})

/**
 * Put what a handoff spent on its lane's spend record, which `positronic
 * budgets` reports. It is written before the finish, under the handoff's id and
 * start time, so running a failed finish again counts it once.
 */
const recordSpend = async (config: InstallConfig, record: HandoffRecord, values: Values): Promise<void> => {
  const amount = values.spent?.trim() === '' ? Number.NaN : Number(values.spent)
  if (!Number.isFinite(amount) || amount < 0) throw new Usage('--spent must be a number, 0 or more')
  resultFrom(values)
  // A handoff that cannot finish records nothing; the finish says why.
  if (record.state !== 'working' || record.handoff.failure !== null || record.handoff.atStop !== null) return
  const lane = record.integrationLane
  if (lane === null) throw new Error(`Handoff ${record.id} names no integration lane to record spend on`)
  const unit = values.unit ?? config.integrations?.find((candidate) => candidate.name === lane)?.budget?.unit ?? 'USD'
  const at = Date.parse(record.startedAt ?? record.createdAt)
  await recordLaneSpend(config, { lane, sourceEventId: record.id, amount, unit, at })
}

const finishChainHandoff = async (
  config: InstallConfig, chain: HandoffChain, record: HandoffRecord, values: Values, portsFor: PortsFor,
): Promise<string> => {
  const result = resultFrom(values)
  if (chain.steps.some((item) => item.id === record.id && item.state === 'done')) return `${record.id} done (already recorded)\n`
  const current = chain.steps[chain.current]
  if (current?.id !== record.id || chain.status === 'stopped' || chain.status === 'done') {
    throw new Error(`Handoff ${record.id} is not an active step of chain ${chain.id}`)
  }
  if (current.result === null) {
    if (record.state !== 'working' || record.handoff.failure !== null || record.handoff.atStop !== null) {
      throw new Error(`Handoff ${record.id} must be working before it can finish`)
    }
    const steps = chain.steps.map((item, index) => index === chain.current
      ? { ...item, state: 'finishing' as const, result: { ...result, produced: [...result.produced] } }
      : item)
    await saveChain(config, { ...chain, steps })
  }
  await finishAndAdvance(config, chain.id, portsFor)
  return `${record.id} done${owed(record)}\n`
}

const stepHandoff = async (
  name: Step, path: string, values: Values, config: InstallConfig, portsFor: PortsFor, owner: HandoffChain | null,
): Promise<string> => {
  const record = await handoffRecords.read(path)
  if (record === null) throw new Error(`No handoff record at ${path}`)
  if (name === 'finish' && values.spent !== undefined) await recordSpend(config, record, values)
  if (name === 'finish' && owner !== null) return finishChainHandoff(config, owner, record, values, portsFor)
  const ports = portsFor(record.harness)
  if (owner !== null && name !== 'deliver') {
    const current = owner.steps[owner.current]
    if (current?.id !== record.id || owner.status === 'done' || owner.status === 'stopped' || current.state === 'finishing') {
      throw new Error(`Cannot ${name} handoff ${record.id} in chain ${owner.id}; inspect the chain status first`)
    }
  }
  let after: HandoffRecord
  try {
    after = name === 'retry' && owner !== null ? await retryChainHandoff(path, record, ports)
      : await changeHandoff(name, path, values, config, ports)
  } catch (error: unknown) {
    if (owner !== null && error instanceof HandoffHarnessFailed) await updateChainHandoff(config, owner, name, error.record)
    throw error
  }
  if (owner !== null && name !== 'deliver') await updateChainHandoff(config, owner, name, after)
  if (name === 'retry' && after.handoff.failure?.operation === 'start') throw new HandoffHarnessFailed(after)
  return `${after.id} ${after.state}${after.handoff.atStop === null ? '' : ` at ${after.handoff.atStop}`}${owed(after)}\n`
}

const retryChainHandoff = async (path: string, record: HandoffRecord, ports: HandoffPorts): Promise<HandoffRecord> => {
  const starting = record.state === 'queued' || record.handoff.failure?.operation === 'start'
  if (starting && await ports.harness.hasSession?.(record.id)) throw unconfirmedStart(record.id)
  return retry(path, ports, { chainStart: starting })
}

const changeHandoff = (name: Step, path: string, values: Values, config: InstallConfig, ports: HandoffPorts): Promise<HandoffRecord> =>
  name === 'stop' ? stopAt(path, need(values.at, '--at'), ports)
    : name === 'resume' ? resume(path, need(values.reply, '--reply'), ports)
    : name === 'finish' ? finish(path, resultFrom(values), ports, stateDir(config.name, process.env))
    : name === 'retry' ? retry(path, ports)
    : name === 'abandon' ? abandon(path)
    : deliverReports(path, ports.reportBack)

const updateChainHandoff = async (config: InstallConfig, owner: HandoffChain, name: Step, record: HandoffRecord) => {
  const paused = record.handoff.failure !== null || record.state === 'needs-person'
  const startFailed = record.handoff.failure?.operation === 'start'
  const stopped = name === 'abandon'
  await saveChain(config, {
    ...owner,
    status: stopped ? 'stopped' : paused ? 'paused' : 'running',
    steps: owner.steps.map((item, index) => index === owner.current
      ? { ...item, state: stopped || startFailed ? 'start-failed' : paused ? 'paused' : 'running', error: record.handoff.failure?.reason ?? null }
      : item),
  })
}

const owed = (record: HandoffRecord): string => {
  const count = record.handoff.reports.filter((report) => report.deliveredAt === null).length
  return count === 0 ? '' : `, ${String(count)} report-back${count === 1 ? '' : 's'} owed`
}

const turn = (record: HandoffRecord): string => {
  const { failure, atStop } = record.handoff
  if (failure !== null) return `yours: retry or abandon the failed ${failure.operation}`
  if (atStop !== null) return `yours: answer stop ${atStop}`
  return 'agent'
}

/** The open handoffs, oldest first, and whose turn each one is. */
const list = async (config: InstallConfig): Promise<string> => {
  const open = (await readAll(config))
    .filter((record) => record.state !== 'done' && record.state !== 'stopped')
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  if (open.length === 0) return 'No open handoffs.\n'
  return open.map((record) => `${record.id}  ${record.state}  ${turn(record)}  ${record.repo}${owed(record)}\n`).join('')
}

const readAll = async (config: InstallConfig): Promise<HandoffRecord[]> => {
  const names = await readdir(handoffsDir(config)).catch((thrown: unknown) => {
    if ((thrown as { code?: unknown }).code === 'ENOENT') return []
    throw thrown
  })
  const paths = names
    .filter((name) => name.endsWith('.json') && !name.endsWith('.sentinel.json') && !name.startsWith('.'))
    .map((name) => join(handoffsDir(config), name))
  const records = await Promise.all(paths.map((path) => handoffRecords.read(path)))
  return records.filter((record): record is HandoffRecord => record !== null)
}

/** No harness offers session start, stop and resume until the adapter kit does. */
export const unavailableHarness = (harness: string): HandoffHarness => {
  const refuse = async (): Promise<never> => {
    throw new Error(`no ${harness} session lifecycle adapter yet; the harness adapter kit provides it`)
  }
  return { start: refuse, stop: refuse, resume: refuse }
}

/** Report back to the instance's chat agent; herdr finds its pane when the prompt is sent. */
export const herdrChat = (config: InstallConfig, run: Command): HandoffReportBack => ({
  resolver: {
    resolve: (role, instance) => {
      if (role !== 'chat' || instance !== config.name) return null
      try {
        runHerdr(run, herdrSession(config), 'agent', 'get', config.name)
        return config.name
      } catch {
        return null
      }
    },
  },
  deliver: async (agent, body) => {
    runHerdr(run, herdrSession(config), 'agent', 'prompt', agent, body)
  },
})
