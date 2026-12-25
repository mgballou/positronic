import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, expect, it } from 'vitest'

import { herdrTaskRuntime } from '../../cli/src/herdr-task.js'
import { questions } from '../../cli/src/install-config.js'
import type { Event, EventDraft, RunSeed, RunState } from '../../../packages/deciding/src/index.js'
import { EMPTY_RUN_STATE, absPath, costPerPoint, dollars, eventId, instant, mins, paneId, percent, reduce, ruleId, taskId, zone } from '../../../packages/deciding/src/index.js'
import type { HerdrRun } from '../../../packages/runtime/src/index.js'
import type { EventLog } from '../../../packages/store/src/event-log.js'
import { finishedTaskCleanup } from '../src/finished-task.js'
import { readSentinels } from '../src/inputs.js'

/**
 * The daemon's cleanup pass against stubbed Herdr replies, after a restart: the finished task's old
 * pane id is closed only while Herdr still names it as that task's.
 */

const session = (value: string) => ({ agent: 'codex', kind: 'session', source: 'codex', value })
const TASK = 'alpha-row'
const PANE = paneId('w1:p1')
const seed: RunSeed = {
  zone: zone('America/New_York'), rate: costPerPoint(0.39), ceiling: percent(85), deadline: null,
  concurrency: 1, idleSpan: mins(20), refill: false, recapWait: mins(10),
}

let scratch: string | undefined
afterEach(async () => {
  if (scratch !== undefined) await rm(scratch, { recursive: true, force: true })
  scratch = undefined
})

/** A finished run whose pane id now holds `holder`, read by a daemon that never launched it. */
async function restarted(holder: string) {
  scratch = await mkdtemp(join(tmpdir(), 'positronic-finished-owner-'))
  const sentinels = join(scratch, 'sentinels')
  await mkdir(sentinels)
  const list: Event[] = []
  const append = async (draft: EventDraft) => {
    const event = { ...draft, id: eventId(`owner-${list.length + 1}`) } as Event
    list.push(event)
    return event
  }
  const log: EventLog = { events: async () => [...list], append, replay: async (state: RunState) => list.reduce(reduce, state) }
  await log.append({
    kind: 'task.started', at: instant(Date.now() - 60_000), task: taskId(TASK), pane: PANE, model: null, effort: null,
    origin: { kind: 'core', rule: ruleId('finished-owner-test') }, causedBy: null,
  })
  await log.append({ kind: 'sentinel.seen', at: instant(Date.now()), task: taskId(TASK), seenAt: instant(Date.now()), outcome: 'Did alpha.', next: null, produced: [] })
  const initial: RunState = {
    ...EMPTY_RUN_STATE(seed),
    queue: [{ id: taskId(TASK), budget: dollars(1), minutes: mins(5), lock: null, brief: 'Do alpha.', cwd: absPath(scratch) }],
  }

  const world = {
    holder, labelled: true,
    panes: [{ pane_id: 'w1:p1', workspace_id: 'w1' }] as { pane_id: string; workspace_id?: string; terminal_id?: string }[],
    agents: [] as { name: string; pane_id: string; workspace_id: string; agent_session?: ReturnType<typeof session>; terminal_id?: string }[],
  }
  const closed: string[] = []
  const run: HerdrRun = (_program, args) => {
    const [area, action, target] = args.slice(2)
    const reply = (result: unknown) => JSON.stringify({ result })
    if (action === 'list' && area === 'pane') return reply({ panes: world.panes })
    if (action === 'list' && area === 'agent') return reply({ agents: world.agents })
    if (area === 'workspace' && action === 'create') return reply({ workspace_id: 'w1', root_pane: world.panes[0] })
    if (action === 'list' && area === 'workspace') {
      return reply({ workspaces: [{ workspace_id: 'w1', ...(world.labelled ? { label: world.holder } : {}) }] })
    }
    if (action === 'close') closed.push(`${area} ${target}`)
    return reply({})
  }
  const answers = ['night-instance', '/tmp/night-instance', 'claude', 'codex', '']
  const config = await questions(async () => answers.shift() ?? '', '/tmp/night-home')
  const herdr = herdrTaskRuntime(config, run)
  const pass = async () => readSentinels(log, await log.replay(initial), {
    sentinelsDir: sentinels, legacyDoneDir: join(scratch!, 'done'), now: instant(Date.now()),
    afterSeen: finishedTaskCleanup(herdr.closeWorkspace),
  })
  const kinds = (kind: string) => list.filter((event) => event.kind === kind)
  return { world, closed, pass, kinds, herdr }
}

it('retires the finished task without closing the pane id a second task now holds', async () => {
  const run = await restarted('beta-row')
  await run.pass()
  await run.pass()
  expect(run.closed).toEqual([])
  expect(run.kinds('agent.retired')).toEqual([expect.objectContaining({ task: TASK })])
  expect(run.kinds('daemon.fault_observed')).toEqual([])
})

it('closes the pane after a restart while it is still the finished task\'s', async () => {
  const run = await restarted(TASK)
  await run.pass()
  expect(run.closed).toEqual(['pane w1:p1'])
  expect(run.kinds('agent.retired')).toHaveLength(1)
})

it('closes the named legacy pane after a restart when only the agent lists a workspace', async () => {
  const run = await restarted(TASK)
  run.world.panes = [{ pane_id: 'w1:p1' }]
  run.world.agents = [{ name: TASK, pane_id: 'w1:p1', workspace_id: 'w1' }]
  await run.pass()
  await run.pass()
  expect(run.closed).toEqual(['pane w1:p1'])
  expect(run.kinds('agent.retired')).toHaveLength(1)
})

it('keeps trying while the owner cannot be read, then leaves a second task\'s pane open', async () => {
  const run = await restarted(TASK)
  run.world.labelled = false
  await run.pass()
  await run.pass()
  expect(run.closed).toEqual([])
  expect(run.kinds('agent.retired')).toEqual([])
  expect(run.kinds('daemon.fault_observed')).toHaveLength(1)

  // A restore hands the id to another task before the owner can be read again.
  run.world.holder = 'beta-row'
  run.world.labelled = true
  await run.pass()
  expect(run.closed).toEqual([])
  expect(run.kinds('agent.retired')).toHaveLength(1)
})

it('spares a named run whose session was not recorded before restart', async () => {
  const run = await restarted(TASK)
  run.world.panes = [{ pane_id: 'w1:p1', workspace_id: 'w1', terminal_id: 'new' }]
  run.world.agents = [{ name: TASK, pane_id: 'w1:p1', workspace_id: 'w1', agent_session: session('later'), terminal_id: 'new' }]
  await run.pass()
  expect(run.closed).toEqual([])
})

it.each(['w2', undefined])('follows the finished session with pane workspace %s while a rerun occupies the old pane', async (workspace) => {
  const run = await restarted(TASK)
  const original = { name: TASK, pane_id: 'w1:p1', workspace_id: 'w1', agent_session: session('first'), terminal_id: 'old' }
  run.world.panes = [original]
  run.world.agents = [original]
  await run.herdr.launch({ name: TASK, harness: 'codex', cwd: '/tmp', command: 'codex', args: [], env: {} })
  const moved = { pane_id: 'w2:p2', terminal_id: 'restored' }
  run.world.panes = [
    { pane_id: 'w1:p1', workspace_id: 'w1', terminal_id: 'new' },
    workspace === undefined ? moved : { ...moved, workspace_id: workspace },
  ]
  run.world.agents = [
    { ...original, agent_session: session('later'), terminal_id: 'new' },
    { ...original, ...moved, workspace_id: 'w2' },
  ]
  await run.pass()
  await run.pass()
  expect(run.closed).toEqual(['pane w2:p2'])
  expect(run.kinds('agent.retired')).toHaveLength(1)
})
