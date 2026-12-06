import type { InstallConfig } from '../../cli/src/install-config.js'
import { herdrSession, runHerdr } from '../../../packages/runtime/src/index.js'
import { command } from '../../cli/src/command.js'
import { external } from './device-health.js'
import type { HerdrRun } from '../../../packages/runtime/src/herdr-session.js'

type CleanupEffects = { external: typeof external; run: HerdrRun }

/** Only a pane recorded in this run is eligible. Unknown git or agent state preserves it. */
export async function cleanupRunPane(config: InstallConfig, pane: string, cwd: string | null, effects: CleanupEffects = { external, run: command }): Promise<string> {
  if (cwd === null) return 'kept: working directory unknown'
  try {
    const dirty = await effects.external(['git', '-C', cwd, 'status', '--porcelain', '--untracked-files=normal'], config.folder, 10_000)
    if (dirty.trim()) return 'kept: uncommitted work'
    const value = JSON.parse(runHerdr(effects.run, herdrSession(config), 'agent', 'get', pane)) as { result?: { agent?: { agent_status?: string } } }
    const status = value.result?.agent?.agent_status
    if (status !== 'idle' && status !== 'done') return `kept: agent ${status ?? 'unknown'}`
    runHerdr(effects.run, herdrSession(config), 'pane', 'close', pane)
    return 'closed: finished idle pane, clean working tree'
  } catch (error) { return `kept: inspection failed: ${String(error)}` }
}

/** RSS of an owned idle pane's shell tree; unknown or active panes are ineligible. */
export async function idlePaneMB(config: InstallConfig, pane: string): Promise<number | null> {
  try {
    const session = herdrSession(config)
    const agent = JSON.parse(runHerdr(command, session, 'agent', 'get', pane)) as { result?: { agent?: { agent_status?: string } } }
    if (!['idle', 'done'].includes(agent.result?.agent?.agent_status ?? 'unknown')) return null
    const info = JSON.parse(runHerdr(command, session, 'pane', 'process-info', '--pane', pane)) as { result?: { process_info?: { shell_pid?: number } } }
    const root = info.result?.process_info?.shell_pid
    if (root === undefined) return null
    const text = await external(['ps', '-axo', 'pid=,ppid=,rss='], config.folder, 10_000)
    const processes = text.trim().split('\n').map(line => line.trim().split(/\s+/).map(Number))
    const seen = new Set<number>(), stack = [root]
    let kb = 0
    while (stack.length > 0) {
      const pid = stack.pop()!
      if (seen.has(pid)) continue
      seen.add(pid)
      kb += processes.find(row => row[0] === pid)?.[2] ?? 0
      for (const row of processes) if (row[1] === pid && row[0] !== undefined) stack.push(row[0])
    }
    return kb * 1024 / 1e6
  } catch { return null }
}
