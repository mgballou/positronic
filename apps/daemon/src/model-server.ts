import { pinnedChainFor } from '../../../packages/deciding/src/index.js'
import type { RunState, Task } from '../../../packages/deciding/src/index.js'

/*
 * A local model server answers one `pi` pane at a time, so `pi` panes on one
 * Ollama server take turns under a machine resource lock (row-locks.ts).
 */

/** The `why` of the hold on a `pi` row while another pane has its server. */
export const MODEL_SERVER_HOLD = 'model-server: another pi pane is on this Ollama server'

const LOOPBACK = new Set(['localhost', 'localhost.', '0.0.0.0', '[::]', '[::1]'])

/** `host-port` for an `OLLAMA_HOST` value, so the ways of naming one server share one lock. */
function serverOf(value: string): string {
  const address = value === '' || value.startsWith(':') ? `127.0.0.1${value}` : value
  try {
    const url = new URL(address.includes('://') ? address : `http://${address}`)
    return `${LOOPBACK.has(url.hostname) ? '127.0.0.1' : url.hostname}-${url.port === '' ? '11434' : url.port}`
  } catch {
    return address
  }
}

// A normalized key keeps the endpoint scope available when a queued hold is replayed.
export const isLocalModelServerLock = (lock: string): boolean =>
  /^resource:ollama-(?:127(?:\.\d{1,3}){3}|\[::ffff:7f[0-9a-f]{2}:[0-9a-f]+\])-\d+$/.test(lock)

/**
 * The lock the runner at `chainIndex` of `task` needs for its model server, or
 * null when it is not a `pi` runner. The server is the agent's `OLLAMA_HOST`,
 * else the daemon's, else Ollama's default. An `envFile` is not read.
 */
export function modelServerLock(task: Task, state: RunState, chainIndex: number, env: NodeJS.ProcessEnv = process.env): string | null {
  const fallback = state.taskKind ?? 'claude'
  const agent = pinnedChainFor(task, state.taskAgents, fallback, state.pools)[chainIndex] ?? {}
  if ((agent.kind ?? fallback) !== 'pi') return null
  return `resource:ollama-${serverOf(agent.env?.['OLLAMA_HOST'] ?? env['OLLAMA_HOST'] ?? '')}`
}
