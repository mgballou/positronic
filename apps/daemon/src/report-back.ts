import { deliverReportBack } from '../../../packages/runtime/src/report-back.js'
import type { ReportBackPaneResolver } from '../../../packages/runtime/src/report-back.js'
import { chatAddress, emptyChatInbox, endChatTurn, enqueueChatMessage } from '../../../packages/runtime/src/chat-inbox.js'
import type { ChatInbox } from '../../../packages/runtime/src/chat-inbox.js'
import { herdrSession, runHerdr } from '../../../packages/runtime/src/herdr-session.js'
import type { HerdrRun } from '../../../packages/runtime/src/herdr-session.js'
import type { InstallConfig } from '../../cli/src/install-config.js'
import { command } from '../../cli/src/command.js'

type RunStatus = 'running' | 'done' | 'blocked'

/** Herdr resolves the instance's stable chat agent immediately before each report. */
export function herdrChatReportBack(config: InstallConfig, run: HerdrRun = command) {
  const session = herdrSession(config)
  let inbox: ChatInbox = emptyChatInbox()
  const deliveredBodies = new Set<string>()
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
  return {
    resolver: {
      resolve(role: string, instance: string): string | null {
        if (role !== 'chat' || instance !== config.name) return null
        return agentStatus(instance) === null ? null : instance
      },
    },
    deliver: async (agent: string, body: string): Promise<void> => {
      const status = agentStatus(agent)
      if (status === null) throw new Error(`Could not read the chat turn state for ${agent}`)
      if (status === 'working' && inbox.pending.some((message) => message.body === body)) return
      const delivery = enqueueChatMessage(inbox, { target: chatAddress(config.name), body }, status === 'working')
      for (const message of delivery.delivered) runHerdr(run, session, 'agent', 'prompt', agent, message.body)
      inbox = delivery.inbox
      for (const message of delivery.delivered) deliveredBodies.add(message.body)
    },
    flush: async (): Promise<void> => {
      if (inbox.pending.length === 0) return
      const status = agentStatus(config.name)
      if (status === null || status === 'working') return
      const delivery = endChatTurn(inbox)
      for (const message of delivery.delivered) runHerdr(run, session, 'agent', 'prompt', config.name, message.body)
      inbox = delivery.inbox
      for (const message of delivery.delivered) deliveredBodies.add(message.body)
    },
    hasPending: (body: string): boolean => inbox.pending.some((message) => message.body === body),
    takeDelivered: (body: string): boolean => {
      if (!deliveredBodies.has(body)) return false
      deliveredBodies.delete(body)
      return true
    },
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
