import { realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { instant, mins } from '../../../packages/deciding/src/index.js'
import { namesFor } from '../../../packages/deciding/src/names.js'
import type { EventDraft } from '../../../packages/deciding/src/index.js'
import type { MachineLocks } from '../../../packages/locks/src/index.js'
import { readText, replaceFile } from '../../../packages/runtime/src/files.js'
import { herdrSession, runHerdr } from '../../../packages/runtime/src/herdr-session.js'
import type { HerdrRun } from '../../../packages/runtime/src/herdr-session.js'
import { launchChat, standingChatLock } from '../../cli/src/chat.js'
import type { InstallConfig } from '../../cli/src/install-config.js'
import { herdrChatReportBack } from './report-back.js'

type Input = {
  config: InstallConfig
  run: HerdrRun
  home: string
  root: string
  clock: () => number
  locks: MachineLocks
  append: (event: EventDraft) => Promise<unknown>
}

type Row = Record<string, unknown>
const object = (value: unknown): value is Row => typeof value === 'object' && value !== null && !Array.isArray(value)
class Refusal extends Error {}

function list({ config, run }: Input, kind: 'agent' | 'workspace' | 'pane', ...args: string[]): Row[] {
  try {
    const response: unknown = JSON.parse(runHerdr(run, herdrSession(config), kind, 'list', ...args))
    const result = object(response) && response['result']
    const rows = object(result) && result[`${kind}s`]
    if (Array.isArray(rows) && rows.every(object)) return rows
  } catch { /* Keep command output and paths out of the event. */ }
  throw new Refusal(`Could not read the ${kind} list`)
}

async function candidates(input: Input, agents: Row[]): Promise<Set<string>> {
  const { config } = input
  const names = namesFor(config.name)
  const found = new Set<string>()
  const folder = await realpath(config.folder)
  for (const workspace of list(input, 'workspace')) {
    const label = workspace['label']
    if (label === names.runPane || (typeof label === 'string' && label.startsWith(names.helperPrefix))) continue
    const id = workspace['workspace_id'] ?? workspace['id']
    if (typeof id !== 'string' || !id) throw new Refusal('Missing workspace id')
    for (const pane of list(input, 'pane', '--workspace', id)) {
      const unnamed = pane['unnamed_agent'] ?? pane['unnamedAgent']
      const kind = object(unnamed) ? unnamed['kind'] : pane['agent_kind']
      const cwd = object(unnamed) ? unnamed['cwd'] ?? pane['cwd'] : pane['cwd']
      const paneId = pane['pane_id'] ?? pane['id']
      if (kind !== config.chat.harness || pane['agent_name'] || agents.some(agent => agent['name'] && agent['pane_id'] === paneId)) continue
      if (typeof cwd !== 'string' || await realpath(cwd).catch(() => cwd) !== folder) continue
      if (typeof paneId !== 'string' || !paneId) throw new Refusal('Missing chat pane id')
      found.add(paneId)
    }
  }
  return found
}

async function recover(input: Input, agents: Row[]) {
  const { config, run, home } = input
  const found = await candidates(input, agents)
  if (found.size > 1) throw new Refusal('Several unnamed panes match the chat')
  const [pane] = found
  if (pane !== undefined) {
    try {
      const response: unknown = JSON.parse(runHerdr(run, herdrSession(config), 'agent', 'rename', pane, config.name))
      if (!object(response) || response['error'] || response['ok'] === false) throw new Error()
    } catch { throw new Refusal('Chat pane rename refused') }
    return 'adopted' as const
  }
  await launchChat(config, run, home)
  return 'started' as const
}

/** Share the retry deadline across lanes and restarts. Reserve it before touching a pane. */
async function tryRecovery(input: Input): Promise<boolean> {
  const { locks, config, root, clock, append } = input
  const claim = await locks.acquire(standingChatLock(config.name), { wait: 0 })
  if (claim.kind !== 'held') return false
  try {
    const path = join(root, 'chat-retry-at')
    const deadline = await readText(path)
    const reserve = (at: number) => replaceFile(path, String(at + mins(10)))
    if (deadline !== null) {
      const retryAt = Number(deadline)
      if (!/^\d+$/.test(deadline.trim()) || !Number.isSafeInteger(retryAt)) {
        const at = instant(clock())
        await reserve(at)
        await append({ at, kind: 'chat.recovery', outcome: 'refused', why: 'Invalid chat retry deadline' })
        return false
      }
      if (clock() < retryAt) return false
    }
    let agents: Row[] | undefined
    try { agents = list(input, 'agent') } catch { /* Reserve the same cooldown for an unreadable list. */ }
    if (agents?.some(agent => agent['name'] === config.name)) return false
    const at = instant(clock())
    await reserve(at)
    let event: EventDraft
    try {
      if (!agents) throw new Refusal('Could not read the agent list')
      event = { at, kind: 'chat.recovery', outcome: await recover(input, agents) }
    } catch (error) {
      const why = error instanceof Refusal ? error.message : 'Chat start failed'
      event = { at, kind: 'chat.recovery', outcome: 'refused', why }
    }
    // A slow lookup or terminal command must not eat into the next retry interval.
    await reserve(Math.max(at, clock()))
    await append(event)
    return event.outcome !== 'refused'
  } finally { await claim.lock.release() }
}

/** Only reports addressed to chat can wake it. Keep normal turn and receipt handling. */
export function standingChat(input: Input) {
  const report = herdrChatReportBack(input.config, input.run)
  return {
    ...report,
    resolver: {
      async resolve(role: string, instance: string) {
        const current = report.resolver.resolve(role, instance)
        if (current !== null || role !== 'chat' || instance !== input.config.name) return current
        return await tryRecovery(input) ? report.resolver.resolve(role, instance) : null
      },
    },
    deliver: async (agent: string, body: string) => {
      if (report.hasPending(body)) await report.flush()
      else await report.deliver(agent, body)
    },
  }
}
