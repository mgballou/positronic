import { randomUUID } from 'node:crypto'
import { mkdir, readdir } from 'node:fs/promises'
import { join } from 'node:path'

import { machineLocks } from '../../../packages/locks/src/index.js'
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

/** A report stays in waiting/ until Herdr acknowledges it, then moves to sent/. */
function chatReports(dir: string) {
  const file = (box: 'waiting' | 'sent', id: string): string => join(dir, box, `${id}.json`)
  const has = async (box: 'waiting' | 'sent', id: string): Promise<boolean> => await readText(file(box, id)) !== null
  return {
    isWaiting: (id: string) => has('waiting', id),
    isSent: (id: string) => has('sent', id),
    /**
     * Oldest first. A file that is not a report is left where it is. So is one that cannot be read,
     * and `unreadable` holds why, so that it does not keep the others from going out.
     */
    async waiting(): Promise<{ readonly due: readonly WaitingReport[]; readonly unreadable: unknown }> {
      const names = await readdir(join(dir, 'waiting')).catch((error: unknown) => {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return []
        throw error
      })
      let unreadable: unknown
      const reports = await Promise.all(names.filter((name) => name.endsWith('.json')).map(async (name) => {
        try {
          return waitingReport(name.slice(0, -'.json'.length), await readText(join(dir, 'waiting', name)))
        } catch (error) {
          unreadable ??= error
          return null
        }
      }))
      const due = reports.filter((report) => report !== null).sort((one, two) => one.at - two.at || one.id.localeCompare(two.id))
      return { due, unreadable }
    },
    async add(report: WaitingReport): Promise<void> {
      if (await has('waiting', report.id)) return
      await mkdir(join(dir, 'waiting'), { recursive: true })
      await createFile(file('waiting', report.id), `${JSON.stringify({ version: 1, body: report.body, at: report.at }, null, 2)}\n`)
    },
    markSent: (id: string) => archiveFile(dir, 'sent', file('waiting', id)),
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
  // Enqueue, send and archive share one lock. The next holder can resume the queue
  // after a dead holder, including a send Herdr may have accepted without a receipt.
  const locks = machineLocks({ root: join(dir, 'locks'), instance: config.name })
  const queue = { kind: 'resource', resource: 'chat-reports' } as const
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
  /** Send what can be read, and hand back why the rest could not be. */
  const release = async (agent: string): Promise<unknown> => {
    const { due, unreadable } = await reports.waiting()
    for (const { id, body } of due) {
      runHerdr(run, session, 'agent', 'prompt', agent, body)
      await reports.markSent(id)
    }
    return unreadable
  }
  return {
    resolver: {
      resolve(role: string, instance: string): string | null {
        if (role !== 'chat' || instance !== config.name) return null
        return agentStatus(instance) === null ? null : instance
      },
    },
    /** Reuse the same ID when retrying a report, including after a restart. */
    deliver: async (agent: string, body: string, id: string = randomUUID()): Promise<void> => {
      const acquired = await locks.acquire(queue, { wait: 30_000 })
      if (acquired.kind === 'busy') throw new Error('Chat report queue is busy')
      try {
        if (await reports.isSent(id)) return
        const status = agentStatus(agent)
        if (status === null) throw new Error(`Could not read the chat turn state for ${agent}`)
        await reports.add({ id, body, at: Date.now() })
        if (status !== 'working') await release(agent)
      } finally {
        await acquired.lock.release()
      }
    },
    /** Throws for a report that cannot be read, after sending the ones that can. */
    flush: async (): Promise<void> => {
      const queued = await reports.waiting()
      let unreadable = queued.unreadable
      if (queued.due.length > 0) {
        const acquired = await locks.acquire(queue)
        if (acquired.kind === 'held') {
          try {
            const status = agentStatus(config.name)
            if (status !== null && status !== 'working') unreadable = await release(config.name)
          } finally {
            await acquired.lock.release()
          }
        }
      }
      if (unreadable !== undefined) throw unreadable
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
