import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { QueueRowSchema } from '../../../packages/records/src/index.js'
import { taskFrom } from '../src/inputs.js'

import type { EventDraft, RunSeed, RunState, Task } from '../../../packages/deciding/src/index.js'
import { EMPTY_RUN_STATE, reduce } from '../../../packages/deciding/src/event.js'
import type { Event } from '../../../packages/deciding/src/event.js'
import {
  absPath, clockFace, costPerPoint, decide, dollars, eventId, instant, lockId, mins, paneId, percent, runId, ruleId, taskId, zone,
} from '../../../packages/deciding/src/index.js'
import { machineLocks } from '../../../packages/locks/src/index.js'
import { dispatchStartTasks, observeRunningTasks } from '../src/dispatch.js'
import type { DaemonTaskRuntime } from '../src/dispatch.js'
import { rowLockResource } from '../src/row-locks.js'
import { claudeCodeAdapter } from '../../../packages/deciding/src/adapters/claude-code.js'
import { promptFor, render } from '../../../packages/deciding/src/prompt.js'

// The row locks read the machine's lock folder from the process environment; keep it in a scratch one.
let stateHome = ''
beforeEach(async () => {
  stateHome = await mkdtemp(join(tmpdir(), 'positronic-nudge-abandon-'))
  vi.stubEnv('XDG_STATE_HOME', stateHome)
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(stateHome, { recursive: true, force: true })
})

const MINUTE = 60_000
const START = 1_800_000_000_000
const IDLE_SPAN = 20

const seed: RunSeed = {
  zone: zone('America/New_York'), rate: costPerPoint(0.39), ceiling: percent(85), deadline: null,
  concurrency: 1, idleSpan: mins(IDLE_SPAN), refill: false, recapWait: mins(10),
}

const quietTask: Task = {
  id: taskId('quiet-row'), budget: dollars(5), minutes: mins(360), lock: lockId('agent-repo'),
  brief: 'A long-run row that goes quiet.', cwd: absPath('/tmp/task-workspace'),
}

const origin = { kind: 'core', rule: ruleId('daemon-start-and-supervise') } as const

/** An in-memory run log the daemon appends to and replays, folded by the real reducer. */
function fixture(options: { readonly pane: 'open' | 'closed'; readonly cleanupFails?: boolean; readonly minutes?: number; readonly until?: number }) {
  const log: EventDraft[] = []
  let now = START
  let pane = options.pane
  let sequence = 0
  let reading: 'working' | 'idle' | null = null
  const task = options.minutes === undefined ? quietTask : { ...quietTask, minutes: mins(options.minutes) }
  let screen = ''
  let state: RunState = { ...EMPTY_RUN_STATE(seed), runId: runId('quiet-run'), phase: 'dispatching', queue: [task] }
  if (options.until !== undefined) {
    state = { ...state, startedAt: instant(now), phase: 'settling', deadline: instant(now + options.until * MINUTE) }
  }
  const append = async (draft: EventDraft): Promise<void> => {
    log.push(draft)
    sequence += 1
    state = reduce(state, { ...draft, id: eventId(`event-${sequence}`) } as Event)
  }
  const prompts: { name: string; text: string }[] = []
  const cleaned: string[] = []
  const runtime: DaemonTaskRuntime = {
    adapters: {
      claude: {
        start: async () => ({ runner: 'pane-1' }), readiness: () => ({ kind: 'ready' as const }), usage: () => null,
        backgroundCommand: claudeCodeAdapter({ configRoot: '/tmp/claude-config', launch: async () => ({ runner: 'pane-1' }) }).backgroundCommand!,
      },
    },
    now: () => now,
    replay: async () => state,
    append,
    sendPrompt: async (name, text) => { prompts.push({ name, text }) },
    observePane: async () => (pane === 'closed' ? { kind: 'closed' } : { kind: 'open', screen }),
    cleanupTask: async (name) => {
      cleaned.push(name)
      if (options.cleanupFails === true) throw new Error('workspace already gone')
    },
    supervision: new Map(),
    paneFaults: new Map(),
    autonomy: { row: 'normal' },
  }
  return {
    log, prompts, cleaned, runtime,
    state: () => state,
    kinds: () => log.map((event) => event.kind),
    advance: (minutes: number) => { now += minutes * MINUTE },
    closePane: () => { pane = 'closed' },
    /** What the pane shows from now on; unchanged between calls, as a waiting pane paints nothing. */
    show: (footer: string) => { screen = ['The check is running.', '\u2500'.repeat(40), '\u276f ', '\u2500'.repeat(40), footer].join('\n') },
    /** The run's window reading for the pane, re-read every tick as the daemon re-reads a status line. */
    readPane: (paneState: 'working' | 'idle') => { reading = paneState },
    start: async () => {
      await append({ at: instant(now), kind: 'task.started', task: quietTask.id, pane: paneId('pane-1'), model: null, effort: null, origin, causedBy: null })
      await append({ at: instant(now), kind: 'lock.taken', lock: lockId('agent-repo'), task: quietTask.id, origin, causedBy: null })
    },
    /** One daemon tick as the daemon runs it: observe the panes, decide, dispatch what was decided. */
    tick: async () => {
      if (reading !== null) {
        state = {
          ...state,
          readings: [{
            kind: 'reading', percent: percent(20), resetFace: clockFace('11:59pm'), weekPercent: null,
            readAt: instant(now), source: paneId('pane-1'), paneState: reading,
          }],
        }
      }
      await observeRunningTasks(state, runtime)
      const decision = decide(state, instant(now))
      await dispatchStartTasks(decision, runtime)
      return decision
    },
  }
}

it('sends one recorded nudge to a quiet task, then abandons it as quiet-after-nudge and releases its lock', async () => {
  const run = fixture({ pane: 'open' })
  await run.start()

  await run.tick()
  expect(run.kinds()).not.toContain('task.nudged')

  run.advance(IDLE_SPAN + 1)
  const first = await run.tick()
  expect(first.commands).toContainEqual({ kind: 'nudge', task: quietTask.id, attempt: 1 })
  expect(run.prompts).toHaveLength(1)
  expect(run.prompts[0]?.name).toBe('quiet-row')
  expect(run.kinds().filter((kind) => kind === 'task.nudged')).toHaveLength(1)
  expect(run.log).toContainEqual(expect.objectContaining({ kind: 'prompt.sent', prompt: 'quiet-task' }))
  // the logged slots are the ones the sent prompt was rendered with.
  const sent = run.log.find((event) => event.kind === 'prompt.sent' && event.prompt === 'quiet-task')
  if (sent?.kind !== 'prompt.sent') throw new Error('quiet-task prompt.sent was not recorded')
  expect(run.prompts[0]?.text.endsWith(render(promptFor('quiet-task'), sent.slots).body)).toBe(true)
  expect(run.state().nudged).toEqual([{ task: quietTask.id, at: instant(START + (IDLE_SPAN + 1) * MINUTE) }])

  // A tick inside the second idle span sends nothing more and abandons nothing.
  run.advance(IDLE_SPAN - 1)
  await run.tick()
  expect(run.prompts).toHaveLength(1)
  expect(run.kinds()).not.toContain('task.abandoned')

  run.advance(2)
  const second = await run.tick()
  expect(second.commands).toContainEqual({ kind: 'abandon', task: quietTask.id, why: 'quiet-after-nudge' })
  expect(run.prompts).toHaveLength(1)
  expect(run.kinds().filter((kind) => kind === 'task.nudged')).toHaveLength(1)
  const tail = run.kinds().slice(-2)
  expect(tail).toEqual(['task.abandoned', 'lock.released'])
  expect(run.log.find((event) => event.kind === 'task.abandoned')).toMatchObject({ why: 'quiet-after-nudge' })
  expect(run.state().abandoned).toMatchObject([{ task: quietTask.id, why: 'quiet-after-nudge' }])
  expect(run.state().locks).toEqual([])
  expect(run.cleaned).toEqual(['quiet-row'])
})

it('does not nudge or abandon a task that keeps painting, so a long-run row is not ended early', async () => {
  const run = fixture({ pane: 'open' })
  await run.start()
  // The pane reads `working` all night: three hours, well past several idle spans.
  run.readPane('working')
  for (let step = 0; step < 18; step += 1) {
    run.advance(10)
    await run.tick()
  }
  expect(run.prompts).toEqual([])
  expect(run.kinds()).not.toContain('task.nudged')
  expect(run.kinds()).not.toContain('task.abandoned')
  expect(run.state().running).toHaveLength(1)
  expect(run.state().locks).toHaveLength(1)
})

it('drops an abandon that has gone stale because the task moved after the decision', async () => {
  const run = fixture({ pane: 'open' })
  await run.start()
  run.advance(IDLE_SPAN + 1)
  await run.tick()
  run.advance(IDLE_SPAN + 1)
  const stale = decide(run.state(), instant(START + (2 * IDLE_SPAN + 2) * MINUTE))
  expect(stale.commands).toContainEqual({ kind: 'abandon', task: quietTask.id, why: 'quiet-after-nudge' })
  // The agent answers the nudge between the decision and its dispatch.
  await run.runtime.append({
    at: instant(START + (2 * IDLE_SPAN + 2) * MINUTE), kind: 'signal.seen', task: quietTask.id,
    signal: { kind: 'file-changed', at: instant(START + (2 * IDLE_SPAN + 2) * MINUTE) },
  })
  await dispatchStartTasks(stale, run.runtime)
  expect(run.kinds()).not.toContain('task.abandoned')
  expect(run.state().locks).toHaveLength(1)
})

it('releases the lock after task.abandoned when the pane of a task that holds one closes', async () => {
  const run = fixture({ pane: 'open' })
  await run.start()
  expect(run.state().locks).toEqual([{ lock: lockId('agent-repo'), by: quietTask.id }])

  run.closePane()
  run.advance(1)
  await run.tick()

  expect(run.kinds().slice(-2)).toEqual(['task.abandoned', 'lock.released'])
  expect(run.log.find((event) => event.kind === 'task.abandoned')).toMatchObject({ task: quietTask.id, why: 'pane-closed' })
  expect(run.log.find((event) => event.kind === 'lock.released')).toMatchObject({ task: quietTask.id, lock: lockId('agent-repo') })
  expect(run.state().locks).toEqual([])
  expect(run.state().running).toEqual([])
  expect(run.cleaned).toEqual(['quiet-row'])
})

it('releases nothing for a task that holds no lock, and does not touch another run\'s hold', async () => {
  const run = fixture({ pane: 'open' })
  await run.start()
  // The other run's hold is a file in the machine's lock folder; the daemon keeps what it still finds there.
  const other = await machineLocks({
    instance: 'other-run/elsewhere-row', root: join(stateHome, 'positronic', 'machine', 'locks'),
  }).acquire({ kind: 'resource', resource: rowLockResource('other-repo') })
  expect(other.kind).toBe('held')
  await run.runtime.append({
    at: instant(START), kind: 'lock.elsewhere',
    holds: [{ lock: lockId('other-repo'), task: taskId('elsewhere-row'), run: runId('other-run') }],
  } as unknown as EventDraft)
  run.closePane()
  await run.tick()
  const released = run.log.filter((event) => event.kind === 'lock.released')
  expect(released).toHaveLength(1)
  expect(run.state().locks).toMatchObject([{ lock: lockId('other-repo'), run: runId('other-run') }])
})

it('keeps the abandon and the lock release when the pane cleanup fails, and records the failure', async () => {
  const run = fixture({ pane: 'open', cleanupFails: true })
  await run.start()
  run.closePane()
  await run.tick()
  expect(run.kinds().slice(-3)).toEqual(['task.abandoned', 'lock.released', 'daemon.fault_observed'])
  expect(run.log.at(-1)).toMatchObject({ operation: 'abandoned task cleanup', task: quietTask.id, message: 'workspace already gone' })
  expect(run.state().locks).toEqual([])
})

it('hands a wake command to the runtime wake hook, and records a hook that throws', async () => {
  const run = fixture({ pane: 'open' })
  const woken: string[] = []
  await dispatchStartTasks(
    { phase: 'recovering', events: [], commands: [{ kind: 'wake', prompt: 'recover-unknown-state' }] },
    { ...run.runtime, wakePrompt: async (prompt) => { woken.push(prompt) } },
  )
  expect(woken).toEqual(['recover-unknown-state'])
  await dispatchStartTasks(
    { phase: 'recovering', events: [], commands: [{ kind: 'wake', prompt: 'recover-unknown-state' }] },
    { ...run.runtime, wakePrompt: async () => { throw new Error('assistant pane gone') } },
  )
  expect(run.log).toContainEqual(expect.objectContaining({
    kind: 'daemon.fault_observed', operation: 'wake recover-unknown-state', message: 'assistant pane gone',
  }))
})

it('records an undelivered nudge without counting it, then retries after one minute', async () => {
  const run = fixture({ pane: 'open' })
  await run.start()
  let accept = false
  const runtime: DaemonTaskRuntime = {
    ...run.runtime,
    sendPrompt: async () => { if (!accept) throw new Error('pane socket closed') },
  }
  run.advance(IDLE_SPAN + 1)
  await dispatchStartTasks(decide(run.state(), instant(START + (IDLE_SPAN + 1) * MINUTE)), runtime)
  expect(run.log).toContainEqual(expect.objectContaining({ kind: 'prompt.undelivered', prompt: 'quiet-task' }))
  expect(run.kinds()).not.toContain('task.nudged')
  accept = true
  await dispatchStartTasks(decide(run.state(), instant(runtime.now())), runtime)
  expect(run.kinds()).not.toContain('task.nudged')
  run.advance(1)
  await dispatchStartTasks(decide(run.state(), instant(runtime.now())), runtime)
  expect(run.kinds().filter((kind) => kind === 'task.nudged')).toHaveLength(1)
})

it('retries a wrap-up the pane did not take', async () => {
  const run = fixture({ pane: 'open', until: 10 })
  await run.start()
  const send = vi.spyOn(run.runtime, 'sendPrompt').mockRejectedValueOnce(new Error('pane socket closed'))
  run.advance(10)

  await run.tick()
  expect(run.log).toContainEqual(expect.objectContaining({
    kind: 'daemon.fault_observed', operation: 'supervision prompt', message: 'pane socket closed',
  }))
  expect(run.kinds()).not.toContain('task.wrap_up_asked')
  expect(run.prompts).toEqual([])

  await wait(run, 30)

  expect(send).toHaveBeenCalledTimes(2)
  expect(run.prompts).toEqual([{ name: 'quiet-row', text: expect.stringMatching(/wrap up/i) }])
  expect(run.kinds().filter((kind) => kind === 'task.wrap_up_asked')).toHaveLength(1)
  expect(run.state().abandoned).toMatchObject([{ task: quietTask.id, why: 'deadline' }])
})

it('spaces out the wrap-up a pane keeps refusing, and still ends the row at the cutoff', async () => {
  const run = fixture({ pane: 'open', until: 10 })
  await run.start()
  vi.spyOn(run.runtime, 'sendPrompt').mockRejectedValue(new Error('pane socket closed'))
  run.advance(10)
  for (let tick = 0; tick < 60; tick += 1) {
    await run.tick()
    run.advance(1 / 60)
  }
  expect(run.state().undelivered).toHaveLength(1)

  await wait(run, 30)
  // At the deadline, then every five minutes of the thirty before the cutoff.
  expect(run.state().undelivered.filter(({ prompt }) => prompt === 'wrap-up')
    .map(({ at }) => Math.round((at - START) / MINUTE) - 10)).toEqual([0, 5, 10, 15, 20, 25])
  expect(run.state().abandoned).toMatchObject([{ task: quietTask.id, why: 'deadline' }])
})

it('runs pane cleanup while the task claim and lock still block another dispatch', async () => {
  const run = fixture({ pane: 'open' })
  const waiting: Task = {
    id: taskId('waiting-row'), budget: dollars(5), minutes: mins(30), lock: lockId('agent-repo'),
    brief: 'Wait for agent-repo.', cwd: absPath('/tmp/task-workspace-2'),
  }
  await run.runtime.append({ at: instant(START), kind: 'queue.loaded', tasks: [quietTask, waiting], origin, causedBy: null })
  await run.start()
  run.advance(IDLE_SPAN + 1)
  await run.tick()
  run.advance(IDLE_SPAN + 1)

  let decisionDuringCleanup: ReturnType<typeof decide> | undefined
  let runningDuringCleanup = 0
  let locksDuringCleanup = 0
  const runtime: DaemonTaskRuntime = {
    ...run.runtime,
    cleanupTask: async () => {
      runningDuringCleanup = run.state().running.length
      locksDuringCleanup = run.state().locks.length
      decisionDuringCleanup = decide(run.state(), instant(START + (2 * IDLE_SPAN + 2) * MINUTE))
    },
  }
  const decision = decide(run.state(), instant(START + (2 * IDLE_SPAN + 2) * MINUTE))
  await dispatchStartTasks(decision, runtime)

  expect(runningDuringCleanup).toBe(1)
  expect(locksDuringCleanup).toBe(1)
  expect(decisionDuringCleanup?.commands.some((command) => command.kind === 'start-task')).toBe(false)
  expect(run.kinds().slice(-2)).toEqual(['task.abandoned', 'lock.released'])
})

/**
 * an accepted abandon retires the task and frees its lock. Here the decision's own `abandon`
 * (quiet-after-nudge) is carried out by the dispatcher, and the proof is the next row on that lock: it
 * starts on the next tick, and the machine lock it takes is its own.
 */
it('frees an accepted abandon\'s lock, so the next row on that lock starts', async () => {
  const run = fixture({ pane: 'open' })
  const waiting: Task = {
    id: taskId('waiting-row'), budget: dollars(5), minutes: mins(30), lock: lockId('agent-repo'),
    brief: 'Wait for agent-repo.', cwd: absPath('/tmp/task-workspace-2'),
  }
  const runtime: DaemonTaskRuntime = {
    ...run.runtime,
    adapters: {
      claude: { start: async (request) => ({ runner: `pane-${request.name ?? ''}` }), readiness: () => ({ kind: 'ready' as const }), usage: () => null },
    },
  }
  let now = START
  const tick = async () => {
    await observeRunningTasks(run.state(), runtime)
    const decision = decide(run.state(), instant(now))
    await dispatchStartTasks(decision, runtime)
    return decision
  }
  const holder = async (): Promise<string | null> => {
    const holders = await machineLocks({ instance: 'probe', root: join(stateHome, 'positronic', 'machine', 'locks') })
      .holders({ kind: 'resource', resource: rowLockResource('agent-repo') })
    // A row lock's holder names its run, its row and the boot that took it (`<run>/<row>#boot=<ms>`).
    return holders[0]?.instance.replace(/#boot=\d+$/, '') ?? null
  }
  const runningIds = () => run.state().running.map((row) => String(row.task.id))
  await runtime.append({ at: instant(START), kind: 'queue.loaded', tasks: [quietTask, waiting], origin, causedBy: null })

  // The quiet row starts through the dispatcher, which takes the machine lock for it; the waiting row cannot start.
  await tick()
  expect(runningIds()).toEqual(['quiet-row'])
  expect(await holder()).toBe('quiet-run/quiet-row')

  now += (IDLE_SPAN + 1) * MINUTE
  run.advance(IDLE_SPAN + 1)
  expect((await tick()).commands).toContainEqual({ kind: 'nudge', task: quietTask.id, attempt: 1 })
  now += (IDLE_SPAN + 1) * MINUTE
  run.advance(IDLE_SPAN + 1)
  expect((await tick()).commands).toContainEqual({ kind: 'abandon', task: quietTask.id, why: 'quiet-after-nudge' })
  expect(run.kinds().slice(-2)).toEqual(['task.abandoned', 'lock.released'])
  expect(await holder()).toBeNull()

  // The next tick starts the row that waited on the lock, and it holds the lock now.
  await tick()
  expect(runningIds()).toEqual(['waiting-row'])
  expect(run.state().locks).toEqual([{ lock: lockId('agent-repo'), by: waiting.id }])
  expect(await holder()).toBe('quiet-run/waiting-row')
  expect(run.kinds()).not.toContain('lock.elsewhere')
})

const SHELL_FOOTER = '  \u23f5\u23f5 auto mode on \u00b7 1 shell \u00b7 \u2193 to manage'
const IDLE_FOOTER = '  \u23f5\u23f5 auto mode on (shift+tab to cycle) \u00b7 \u2190 for agents'

/** Ticks once a minute, as a daemon whose pane paints nothing sees it. */
const wait = async (run: ReturnType<typeof fixture>, minutes: number): Promise<void> => {
  for (let minute = 0; minute < minutes; minute += 1) {
    run.advance(1)
    await run.tick()
  }
}

it('keeps a pane whose background command runs while it paints nothing for over three idle spans', async () => {
  const run = fixture({ pane: 'open' })
  await run.start()
  run.show(SHELL_FOOTER)
  await run.tick()
  await wait(run, 3 * IDLE_SPAN + 5)

  expect(run.log).not.toContainEqual(expect.objectContaining({ kind: 'prompt.sent', prompt: 'quiet-task' }))
  expect(run.kinds()).not.toContain('task.nudged')
  expect(run.kinds()).not.toContain('task.abandoned')
  expect(run.state().running).toHaveLength(1)
  expect(run.state().locks).toHaveLength(1)
  expect(run.log).toContainEqual(expect.objectContaining({
    kind: 'task.background_seen', task: quietTask.id, evidence: SHELL_FOOTER.trim(),
  }))
})

it('still nudges and then drops a pane with no background command that paints nothing', async () => {
  const run = fixture({ pane: 'open' })
  await run.start()
  run.show(IDLE_FOOTER)
  await run.tick()
  await wait(run, 3 * IDLE_SPAN + 5)

  expect(run.kinds()).not.toContain('task.background_seen')
  expect(run.log.filter((event) => event.kind === 'task.nudged')).toHaveLength(1)
  expect(run.log.find((event) => event.kind === 'task.abandoned')).toMatchObject({ why: 'quiet-after-nudge' })
})

it('quiets the clock from the end of the command, not from the last paint', async () => {
  const run = fixture({ pane: 'open' })
  await run.start()
  run.show(SHELL_FOOTER)
  await run.tick()
  await wait(run, 30)
  run.show(IDLE_FOOTER)
  await wait(run, IDLE_SPAN - 2)
  expect(run.kinds()).not.toContain('task.nudged')
  await wait(run, 3)
  expect(run.kinds()).toContain('task.nudged')
})

it('drops a row at its budget when its background command never ends', async () => {
  const run = fixture({ pane: 'open', minutes: 90 })
  await run.start()
  run.show(SHELL_FOOTER)
  await run.tick()
  await wait(run, 89)
  expect(run.kinds()).not.toContain('task.abandoned')

  await wait(run, 1)
  expect(run.log.find((event) => event.kind === 'task.abandoned')).toMatchObject({ why: 'no-signal-past-backstop' })
  expect(run.state().locks).toEqual([])
})

it('asks once at the deadline and accepts a sentinel during the grace period', async () => {
  const run = fixture({ pane: 'open', until: 10 })
  await run.start()
  run.advance(10)
  await run.tick()
  expect(run.prompts).toEqual([{ name: 'quiet-row', text: expect.stringMatching(/wrap up/i) }])
  run.advance(29)
  await run.tick()
  expect(run.prompts).toHaveLength(1)
  expect(run.state().running).toHaveLength(1)
  const at = instant(START + 39 * MINUTE)
  await run.runtime.append({ kind: 'sentinel.seen', task: quietTask.id, at, seenAt: at, outcome: 'Done.', next: null })
  expect((await run.tick()).phase).toBe('reporting')
  expect(run.state().running).toEqual([])
  expect(run.state().abandoned).toEqual([])
})

it('releases even a working pane and publishes at the absolute cutoff', async () => {
  const run = fixture({ pane: 'open', until: 10 })
  await run.start()
  run.readPane('working')
  run.advance(14)
  await run.tick()
  const signal = { kind: 'file-changed', at: instant(START + 39 * MINUTE) } as const
  await run.runtime.append({ at: signal.at, kind: 'signal.seen', task: quietTask.id, signal })
  run.advance(26)
  const decision = await run.tick()
  expect(run.log.find(event => event.kind === 'task.abandoned')).toMatchObject({ lastSignal: signal })
  expect(run.state().abandoned).toMatchObject([{ task: quietTask.id, why: 'deadline' }])
  expect(run.state().locks).toEqual([])
  expect(decision.commands).toContainEqual(expect.objectContaining({ kind: 'publish' }))
})

it('keeps a background command past its planning estimate before the deadline', async () => {
  const run = fixture({ pane: 'open', minutes: 25, until: 120 })
  await run.start()
  run.show(SHELL_FOOTER)
  await run.tick()
  run.advance(26)
  await run.tick()
  expect(run.prompts).toEqual([])
  expect(run.state().running).toHaveLength(1)
})

it('keeps a waiting six-hour row at hours two and five and applies its own backstop at six', async () => {
  const run = fixture({ pane: 'open' })
  await run.start()
  run.show(SHELL_FOOTER)
  await run.tick()
  await wait(run, 120)
  expect(run.state().running).toHaveLength(1)
  await wait(run, 180)
  expect(run.state().running).toHaveLength(1)
  expect(run.kinds()).not.toContain('task.nudged')
  await wait(run, 60)
  expect(run.state().abandoned).toMatchObject([{ why: 'no-signal-past-backstop' }])
})

async function checkpointRun() {
  const stateFile = join(stateHome, 'checkpoint.txt')
  await writeFile(stateFile, 'step 1')
  const task = taskFrom(QueueRowSchema.parse({
    id: quietTask.id, minutes: 360, budget: 5, lock: quietTask.lock, cwd: stateHome,
    brief: quietTask.brief, stateFile,
  }))
  const run = fixture({ pane: 'open' })
  await run.runtime.append({ kind: 'queue.loaded', tasks: [task], at: instant(START), origin, causedBy: null })
  await run.tick()
  expect(run.state().running).toHaveLength(1)
  return { run, stateFile }
}

it.each(['pane', 'file'])('after a quiet nudge, changing %s keeps a stalled row alive until updates stop', async (source) => {
  const { run, stateFile } = source === 'file' ? await checkpointRun() : { run: fixture({ pane: 'open' }), stateFile: '' }
  if (source === 'pane') await run.start()
  run.show(IDLE_FOOTER)
  await run.tick()
  for (let i = 0; i < 2 * IDLE_SPAN && !run.kinds().includes('task.nudged'); i++) await wait(run, 1)
  expect(run.kinds()).toContain('task.nudged')
  for (let step = 2; step <= 6; step++) {
    if (source === 'file') await writeFile(stateFile, 'x'.repeat(step))
    else run.show(`step ${step}`)
    await wait(run, 10)
    expect(run.state().running).toHaveLength(1)
  }
  await wait(run, IDLE_SPAN)
  expect(run.state().abandoned).toMatchObject([{ why: 'quiet-after-nudge' }])
})

it('dispatches one continuation after a crash and never continues that continuation', async () => {
  const { run, stateFile } = await checkpointRun()
  run.closePane()
  run.advance(1)
  await run.tick()
  expect(run.state().queue).toHaveLength(2)
  const child = run.state().queue[1]!
  expect(child.id).not.toBe(quietTask.id)
  expect(run.state().owed).toContain(child.id)
  await run.tick()
  expect(run.prompts.at(-1)?.name).toBe(child.id)
  expect(run.prompts.at(-1)?.text).toContain(stateFile)
  expect(run.prompts.at(-1)?.text).toContain(quietTask.brief)
  await run.tick()
  expect(run.state().abandoned).toHaveLength(2)
  expect(run.state().queue).toHaveLength(2)
})

it('credits a checkpoint written during daemon downtime only until its own idle span ends', async () => {
  const { run, stateFile } = await checkpointRun()
  await run.tick()
  run.advance(21)
  await run.tick()
  expect(run.kinds()).toContain('task.nudged')
  run.runtime.supervision.clear()
  const modified = (START + 40 * MINUTE) / 1000
  await utimes(stateFile, modified, modified)
  run.advance(21)
  await run.tick()
  expect(run.state().running).toHaveLength(1)
  run.runtime.supervision.clear()
  run.advance(18)
  await run.tick()
  expect(run.state().abandoned).toMatchObject([{ why: 'quiet-after-nudge' }])
})
