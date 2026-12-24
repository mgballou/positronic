/**
 * **One unattended task pane, driven through the daemon's own tick.**
 *
 * The level-1 guards for FM-PM-02, FM-PM-03 and FM-US-05 start a row and read
 * its pane the way the daemon does: `dispatchStartTasks` starts it through the
 * harness adapter and the Herdr task runtime, and each tick is
 * `observeRunningTasks`, then `decide`, then `dispatchStartTasks`. Only Herdr
 * itself is fake: it answers from the screen the test puts up and records
 * every call, so a guard can see the keys pressed and the prompts sent.
 */

import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { questions } from '../../apps/cli/src/install-config.js'
import { herdrTaskRuntime } from '../../apps/cli/src/herdr-task.js'
import { dispatchStartTasks, observeRunningTasks } from '../../apps/daemon/src/dispatch.js'
import type { DaemonTaskRuntime } from '../../apps/daemon/src/dispatch.js'
import { HARNESS_ADAPTERS } from '../../packages/deciding/src/adapters/registry.js'
import type { TaskAgentKind } from '../../packages/deciding/src/config.js'
import { decide } from '../../packages/deciding/src/decide.js'
import type { Decided } from '../../packages/deciding/src/decide.js'
import { EMPTY_RUN_STATE, reduce } from '../../packages/deciding/src/event.js'
import type { Event, EventDraft, RunSeed, RunState } from '../../packages/deciding/src/event.js'
import { absPath, costPerPoint, dollars, eventId, instant, mins, percent, runId, taskId, zone } from '../../packages/deciding/src/primitives.js'
import type { Task } from '../../packages/deciding/src/queue.js'
import type { HerdrRun } from '../../packages/runtime/src/index.js'

export const START = Date.UTC(2026, 8, 13, 7, 0) // 3 AM in New York, 13 September

const MODELS: Readonly<Record<TaskAgentKind, string>> = {
  claude: 'claude-opus-5', codex: 'gpt-6-luna', cursor: 'auto', copilot: 'gpt-6-luna', opencode: 'glm-5', pi: 'qwen', agy: 'gemini-3',
}

export type UnattendedPane = Awaited<ReturnType<typeof unattendedPane>>

/** Herdr as the task runtime calls it: one pane per workspace, each showing `shown`, and every call kept. */
function fakeHerdr(screen: string) {
  const fake = { shown: screen, calls: [] as string[][], panes: new Set<string>(), run: (() => '{}') as HerdrRun }
  fake.run = (_program, args) => {
    const command = args.slice(2)
    fake.calls.push(command)
    const [noun, verb] = command
    if (noun === 'workspace' && verb === 'create') {
      const label = command[command.indexOf('--label') + 1] ?? ''
      fake.panes.add(`pane:${label}`)
      return JSON.stringify({ result: { root_pane: { pane_id: `pane:${label}` }, workspace: { workspace_id: `ws:${label}` } } })
    }
    if (noun === 'workspace' && verb === 'close') {
      fake.panes.delete(`pane:${(command[2] ?? '').slice('ws:'.length)}`)
      return '{}'
    }
    if (noun === 'pane' && verb === 'list') return JSON.stringify({ result: { panes: [...fake.panes].map((pane_id) => ({ pane_id })) } })
    if (noun === 'workspace' && verb === 'list') {
      const labels = [...fake.panes].map((pane_id) => pane_id.slice('pane:'.length))
      return JSON.stringify({ result: { workspaces: labels.map((label) => ({ workspace_id: `ws:${label}`, label })) } })
    }
    if (noun === 'agent' && verb === 'list') return JSON.stringify({ result: { agents: [] } })
    if (noun === 'pane' && verb === 'read') return JSON.stringify({ result: { text: fake.shown } })
    if (noun === 'agent' && verb === 'get') return JSON.stringify({ result: { agent: { agent_status: 'idle' } } })
    return '{}'
  }
  return fake
}

/** A scratch home and folder, a fake Herdr showing `screen`, and one row on `kind` in a run. */
export async function unattendedPane(kind: TaskAgentKind, screen: string) {
  const root = await mkdtemp(join(tmpdir(), 'positronic-unattended-pane-'))
  const home = join(root, 'home')
  const folder = join(root, 'work')
  await mkdir(home, { recursive: true })
  await mkdir(folder, { recursive: true })
  const answers = ['night-instance', join(root, 'instance'), kind, '', '']
  const config = await questions(async () => answers.shift() ?? '', home)

  const fake = fakeHerdr(screen)
  const { calls, panes } = fake
  const pane = herdrTaskRuntime(config, fake.run, home)

  const seed: RunSeed = {
    zone: zone('America/New_York'), rate: costPerPoint(0.39), ceiling: percent(85), deadline: null,
    concurrency: 1, idleSpan: mins(20), refill: false, recapWait: mins(10), taskKind: kind === 'claude' ? 'claude' : 'codex',
  }
  const task: Task = {
    id: taskId(`night-row-${kind}`), budget: dollars(5), minutes: mins(600), lock: null,
    brief: 'Carry on with the night row.', cwd: absPath(folder), agent: { kind, model: MODELS[kind] },
  }
  const log: EventDraft[] = []
  let state: RunState = { ...EMPTY_RUN_STATE(seed), runId: runId('night-run'), phase: 'dispatching', queue: [task] }
  let now = START
  const append = async (draft: EventDraft): Promise<void> => {
    log.push(draft)
    state = reduce(state, { ...draft, id: eventId(`event-${String(log.length)}`) } as Event)
  }
  const harness = kind === 'claude' ? 'claude-code' : kind
  const runtime: DaemonTaskRuntime = {
    adapters: { [kind]: HARNESS_ADAPTERS[harness]({ launch: pane.launch }) },
    now: () => now,
    replay: async () => state,
    append,
    sendPrompt: pane.sendPrompt,
    observePane: pane.observePane,
    sendKeys: pane.sendKeys,
    cleanupTask: pane.closeWorkspace,
    screens: new Map(),
    supervision: new Map(),
    paneFaults: new Map(),
    autonomy: { row: 'normal' },
  }
  const name = String(task.id)
  return {
    task, folder, home, log,
    state: () => state,
    kinds: () => log.map((event) => event.kind),
    show: (text: string) => { fake.shown = text },
    now: () => now,
    advance: (ms: number) => { now += ms },
    /** The keys Herdr was asked to press in this row's pane, one list per call. */
    keys: () => calls.filter((call) => call[0] === 'agent' && call[1] === 'send-keys' && call[2] === name).map((call) => call.slice(3)),
    /** The prompts Herdr was asked to type into this row's pane. */
    prompts: () => calls.filter((call) => call[0] === 'agent' && call[1] === 'prompt' && call[2] === name).map((call) => call[3] ?? ''),
    paneOpen: () => panes.has(`pane:${name}`),
    /** Start the row as the daemon dispatches a `start-task`. */
    start: async () => {
      const decided: Decided = { phase: 'dispatching', events: [], commands: [{ kind: 'start-task', task: task.id }] }
      await dispatchStartTasks(decided, runtime)
    },
    /** One daemon tick: observe the panes, decide, dispatch what was decided. */
    tick: async () => {
      await observeRunningTasks(state, runtime)
      await dispatchStartTasks(decide(state, instant(now)), runtime)
    },
    /** A run fault or an escalation: what pages the person. */
    pages: () => log.filter((event) => event.kind === 'fault.raised' || event.kind === 'fault.escalated'),
    close: () => rm(root, { recursive: true, force: true }),
  }
}
