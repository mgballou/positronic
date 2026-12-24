import { randomUUID } from 'node:crypto'
import { mkdir, readdir } from 'node:fs/promises'
import { join } from 'node:path'

import { deliverReportBack } from '../../../packages/runtime/src/report-back.js'
import type { ReportBackPaneResolver } from '../../../packages/runtime/src/report-back.js'
import { archiveFile, createFile, readText } from '../../../packages/runtime/src/files.js'
import { herdrSession, runHerdr } from '../../../packages/runtime/src/herdr-session.js'
import type { HerdrRun } from '../../../packages/runtime/src/herdr-session.js'
import type { InstallConfig } from '../../cli/src/install-config.js'
import { command } from '../../cli/src/command.js'

type RunStatus = 'running' | 'done' | 'blocked'

type WaitingReport = { readonly id: string; readonly body: string; readonly at: number }

/** The instance's folder for reports to its chat, shared by every daemon that serves the instance. */
export const chatReportsDir = (instanceState: string): string => join(instanceState, 'chat-reports')

/**
 * **Reports to a chat, one file each, so a busy chat's reports outlive the daemon.** A report waits
 * in `waiting/` and is moved to `sent/` just before it goes to the pane. That move is the intent:
 * a daemon killed after it leaves a report that counts as landed, and of two daemons that try to
 * send one report only one can move its file. A send that failed puts the file back.
 */
function chatReports(dir: string) {
  const file = (box: 'waiting' | 'sent', id: string): string => join(dir, box, `${id}.json`)
  const has = async (box: 'waiting' | 'sent', id: string): Promise<boolean> => await readText(file(box, id)) !== null
  const move = async (id: string, from: 'waiting' | 'sent', to: 'waiting' | 'sent'): Promise<boolean> => {
    try {
      await archiveFile(dir, to, file(from, id))
      return true
    } catch (error) {
      if (await has(from, id)) throw error
      return false
    }
  }
  return {
    isWaiting: (id: string) => has('waiting', id),
    isSent: (id: string) => has('sent', id),
    /** Oldest first. A file that is not a report is left where it is. */
    async waiting(): Promise<readonly WaitingReport[]> {
      const names = await readdir(join(dir, 'waiting')).catch((error: unknown) => {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return []
        throw error
      })
      const reports = await Promise.all(names.filter((name) => name.endsWith('.json')).map(async (name) =>
        waitingReport(name.slice(0, -'.json'.length), await readText(join(dir, 'waiting', name)))))
      return reports.filter((report) => report !== null).sort((one, two) => one.at - two.at || one.id.localeCompare(two.id))
    },
    async add(report: WaitingReport): Promise<void> {
      if (await has('sent', report.id)) return
      await mkdir(join(dir, 'waiting'), { recursive: true })
      await createFile(file('waiting', report.id), `${JSON.stringify({ version: 1, body: report.body, at: report.at }, null, 2)}\n`)
    },
    take: (id: string) => move(id, 'waiting', 'sent'),
    putBack: (id: string) => move(id, 'sent', 'waiting'),
  }
}

function waitingReport(id: string, text: string | null): WaitingReport | null {
  let value: unknown
  try { value = JSON.parse(text ?? 'null') } catch { return null }
  if (typeof value !== 'object' || value === null || !('body' in value) || typeof value.body !== 'string') return null
  return { id, body: value.body, at: 'at' in value && typeof value.at === 'number' ? value.at : 0 }
}

/**
 * Herdr resolves the instance's stable chat agent immediately before each report. `dir` is
 * `chatReportsDir`: a report the chat is too busy for waits there, whichever daemon left it.
 */
export function herdrChatReportBack(config: InstallConfig, dir: string, run: HerdrRun = command) {
  const session = herdrSession(config)
  const reports = chatReports(dir)
  const agentStatus = (agent: string): string | null => {
    try {
      const value: unknown = JSON.parse(runHerdr(run, session, 'agent', 'get', agent))
      if (typeof value !== 'object' || value === null || !('result' in value) ||
          typeof value.result !== 'object' || value.result === null || !('agent' in value.result) ||
          typeof value.result.agent !== 'object' || value.result.agent === null ||
          !('agent_status' in value.result.agent) || typeof value.result.agent.agent_status !== 'string') return null
      return value.result.agent.agent_status
    } catch {
      return null
    }
  }
  const release = async (agent: string): Promise<void> => {
    for (const { id, body } of await reports.waiting()) {
      if (!await reports.take(id)) continue
      try {
        runHerdr(run, session, 'agent', 'prompt', agent, body)
      } catch (error) {
        await reports.putBack(id)
        throw error
      }
    }
  }
  return {
    resolver: {
      resolve(role: string, instance: string): string | null {
        if (role !== 'chat' || instance !== config.name) return null
        return agentStatus(instance) === null ? null : instance
      },
    },
    /** `id` names the report across restarts; one already waiting or sent under it is not sent again. */
    deliver: async (agent: string, body: string, id: string = randomUUID()): Promise<void> => {
      const status = agentStatus(agent)
      if (status === null) throw new Error(`Could not read the chat turn state for ${agent}`)
      await reports.add({ id, body, at: Date.now() })
      if (status !== 'working') await release(agent)
    },
    flush: async (): Promise<void> => {
      if ((await reports.waiting()).length === 0) return
      const status = agentStatus(config.name)
      if (status !== null && status !== 'working') await release(config.name)
    },
    isWaiting: reports.isWaiting,
    isSent: reports.isSent,
  }
}

/** Send a run-origin report only when its work stops blocked, resolving chat at delivery time. */
export async function reportRunToChat(input: {
  readonly origin: 'run'
  readonly status: RunStatus
  readonly instance: string
  readonly body: string
  readonly resolver: ReportBackPaneResolver
  readonly deliver: (pane: string, body: string) => void | Promise<void>
}): Promise<boolean> {
  if (input.status !== 'blocked') return false
  return deliverReportBack(
    { role: 'chat', instance: input.instance },
    input.resolver,
    (pane) => input.deliver(pane, input.body),
  )
}
