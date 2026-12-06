import type { HandoffHarness, HandoffPorts, HandoffReportBack } from '../../../src/handoff.js'

export type HarnessCall =
  | { readonly operation: 'start'; readonly repo: string; readonly ask: string; readonly stops: readonly string[] }
  | { readonly operation: 'stop'; readonly sessionId: string; readonly stop: string }
  | { readonly operation: 'resume'; readonly sessionId: string; readonly reply: string }

type Operation = HarnessCall['operation']

/**
 * A harness that records each call. `failNext(operation)` makes the next call
 * of that kind reject after it is recorded, as a crashed session would.
 */
export const fakeHarness = (
  sessionId = 'session-1',
): HandoffHarness & { readonly calls: HarnessCall[]; failNext(operation: Operation): void } => {
  const calls: HarnessCall[] = []
  const failing = new Set<Operation>()
  const settle = (operation: Operation): void => {
    if (failing.delete(operation)) throw new Error(`${operation} failed in the harness`)
  }
  return {
    calls,
    failNext: (operation) => {
      failing.add(operation)
    },
    start: async ({ repo, ask, stops }) => {
      calls.push({ operation: 'start', repo, ask, stops })
      settle('start')
      return sessionId
    },
    stop: async (id, stop) => {
      calls.push({ operation: 'stop', sessionId: id, stop })
      settle('stop')
    },
    resume: async (id, reply) => {
      calls.push({ operation: 'resume', sessionId: id, reply })
      settle('resume')
    },
  }
}

/** A chat whose pane the test can move or take away. Deliveries land in `delivered`. */
export const fakeChat = (
  pane: string | null = 'pane-1',
): HandoffReportBack & { pane: string | null; readonly delivered: { pane: string; body: string }[] } => {
  const chat = {
    pane,
    delivered: [] as { pane: string; body: string }[],
    resolver: { resolve: (role: string): string | null => (role === 'chat' ? chat.pane : null) },
    deliver: async (to: string, body: string): Promise<void> => {
      chat.delivered.push({ pane: to, body })
    },
  }
  return chat
}

export const fakePorts = (): HandoffPorts & {
  readonly harness: ReturnType<typeof fakeHarness>
  readonly reportBack: ReturnType<typeof fakeChat>
} => ({ harness: fakeHarness(), reportBack: fakeChat() })
