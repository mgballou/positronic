/**
 * A real daemon session on a fake herdr, for the guards that follow a prompt
 * out of the daemon: `boot`, the herdr task runtime and the helper start all
 * run as they do at night, and only the herdr process is replaced.
 */

import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'

import { questions, writeConfig } from '../../../apps/cli/src/install-config.js'
import type { InstallConfig } from '../../../apps/cli/src/install-config.js'
import { boot } from '../../../apps/daemon/src/main.js'
import type { DaemonSession } from '../../../apps/daemon/src/main.js'
import { dollars, mins, paneId, taskId } from '../../../packages/deciding/src/primitives.js'
import type { Instant } from '../../../packages/deciding/src/primitives.js'
import type { Task } from '../../../packages/deciding/src/queue.js'
import { machineLocks } from '../../../packages/locks/src/index.js'
import type { HerdrRun } from '../../../packages/runtime/src/herdr-session.js'

/** Every herdr call the daemon made, without the session flag. */
export type FakeHerdr = { readonly run: HerdrRun; readonly calls: string[][]; readonly promptedTo: () => readonly string[] }

/**
 * Herdr with the given agents in the given panes, every one working. It
 * answers the pane reader, `agent get`, and a helper's start and prompt.
 */
export function fakeHerdr(agents: Readonly<Record<string, string>>): FakeHerdr {
  const calls: string[][] = []
  const started: string[] = []
  const run: HerdrRun = (_program, args) => {
    const rest = args[0] === '--session' ? args.slice(2) : args
    calls.push(rest)
    const [noun, verb, name] = rest
    if (noun === 'pane' && verb === 'list') {
      return JSON.stringify({ result: { panes: Object.values(agents).map((pane) => ({ pane_id: pane })) } })
    }
    if (noun === 'pane' && verb === 'read') return JSON.stringify({ result: { text: 'Working on the brief\n❯ ' } })
    if (noun === 'agent' && verb === 'get') {
      return JSON.stringify({ result: { agent: { agent_status: 'working', ...(agents[name ?? ''] === undefined ? {} : { pane_id: agents[name ?? ''] }) } } })
    }
    if (noun === 'agent' && verb === 'list') return JSON.stringify({ result: { agents: started.map((agent) => ({ name: agent })) } })
    if (noun === 'workspace' && verb === 'create') return JSON.stringify({ result: { workspace_id: 'ws-1', root_pane: { pane_id: 'wh:p1' } } })
    if (noun === 'agent' && verb === 'start') {
      started.push(name ?? '')
      return '{}'
    }
    if (noun === 'agent' && verb === 'prompt') return '{}'
    throw new Error(`unexpected call ${rest.join(' ')}`)
  }
  const promptedTo = () => calls.filter(([noun, verb]) => noun === 'agent' && verb === 'prompt').map((call) => call[2] ?? '')
  return { run, calls, promptedTo }
}

export const row = (id: string, pool: string): Task => ({
  id: taskId(id),
  budget: dollars(2),
  minutes: mins(30),
  lock: null,
  brief: 'queue/briefs/x.md',
  agent: { model: pool === 'codex' ? 'gpt-5.6-luna' : 'claude-opus-5', pool },
})

/**
 * A daemon on a refilling lane, started and dispatching, with `queue` loaded
 * and each of `running` started on its pane. `edit` changes the config first.
 */
export async function nightDaemon(input: {
  readonly scratch: string
  readonly now: () => number
  readonly herdr: FakeHerdr
  readonly queue: readonly Task[]
  readonly running: readonly { readonly task: string; readonly pane: string; readonly pool: string }[]
  readonly edit?: (config: InstallConfig) => void
}): Promise<DaemonSession & { readonly home: string }> {
  const home = join(input.scratch, 'home')
  const folder = join(input.scratch, 'instance')
  await mkdir(join(home, '.claude', 'statusline'), { recursive: true })
  await mkdir(folder, { recursive: true })
  const answers = ['nova', folder, 'claude', 'claude,codex', '']
  const config = await questions(async () => answers.shift()!, home)
  config.seeds = { rate: 0.5, ceiling: 85 }
  config.lanes.push({ name: 'night', at: '00:00', until: '23:59', on: true, refill: true, concurrency: 8 })
  input.edit?.(config)
  await writeConfig(config)
  const until = new Date(input.now() + 6 * 3_600_000)
  const hhmm = `${String(until.getHours()).padStart(2, '0')}:${String(until.getMinutes()).padStart(2, '0')}`
  const session = await boot(
    ['--config', folder, '--lane', 'night', '--run', 'night-run', '--until', hhmm],
    { HOME: home, XDG_STATE_HOME: input.scratch },
    {
      now: input.now,
      herdrRun: input.herdr.run,
      locks: machineLocks({ instance: config.name, root: join(input.scratch, 'positronic', 'machine', 'locks') }),
    },
  )
  if (!('log' in session)) throw new Error('the daemon did not boot')
  const at = input.now() as Instant
  const origin = { kind: 'schedule' } as const
  const claim = (await session.log.events()).find((event) => event.kind === 'run.claimed')
  const started = await session.log.append({ kind: 'run.started', at, origin, causedBy: claim?.id ?? null, deadline: null })
  await session.log.append({ kind: 'phase.entered', at, origin, causedBy: started.id, phase: 'dispatching', from: 'armed' })
  await session.log.append({ kind: 'queue.loaded', at, origin, causedBy: null, tasks: [...input.queue] })
  for (const active of input.running) {
    await session.log.append({
      kind: 'task.started', at, task: taskId(active.task), pane: paneId(active.pane), model: null, effort: null,
      pool: active.pool, origin, causedBy: null,
    })
  }
  return Object.assign(session, { home })
}
