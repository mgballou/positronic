import { expect, it } from 'vitest'

import type { EventDraft, Fault, RunSeed, RunState, Task } from '../../../packages/deciding/src/index.js'
import { completionOf, quietOf } from '../../../packages/deciding/src/completion.js'
import { EMPTY_RUN_STATE, reduce } from '../../../packages/deciding/src/event.js'
import { CORE_FRAGMENTS } from '../../../packages/deciding/src/prompt.js'
import { absPath, costPerPoint, decide, dollars, duration, eventId, instant, mins, paneId, percent, taskId, zone } from '../../../packages/deciding/src/index.js'
import type { ChosenAgent } from '../../../packages/deciding/src/task-agent.js'
import { claudeCodeAdapter } from '../../../packages/deciding/src/adapters/claude-code.js'
import { codexAdapter } from '../../../packages/deciding/src/adapters/codex.js'
import { copilotAdapter } from '../../../packages/deciding/src/adapters/copilot.js'
import { piAdapter } from '../../../packages/deciding/src/adapters/pi.js'
import { RECORDED_ADAPTER_FIXTURES } from '../../../packages/deciding/src/adapter-kit/recorded.js'
import { runAdapterKit } from '../../../packages/deciding/src/adapter-kit/fixtures.js'
import { observeTask, startAndObserveTask } from '../src/supervise.js'

const task: Task = {
  id: taskId('selected-task'),
  budget: dollars(5),
  minutes: duration(20),
  lock: null,
  brief: 'Use the real task brief as the harness prompt.',
  cwd: absPath('/tmp/task-workspace'),
  agent: { kind: 'codex', model: 'gpt-6-luna' },
}
const chosen: ChosenAgent = { kind: 'codex', model: 'gpt-6-luna' }
const seed: RunSeed = {
  zone: zone('America/New_York'), rate: costPerPoint(0.39), ceiling: percent(85), deadline: null,
  concurrency: 1, idleSpan: mins(20), refill: false, recapWait: mins(10),
}
const state: RunState = EMPTY_RUN_STATE(seed)

it('starts the selected harness with the task brief and records a closed pane', async () => {
  const launches: Array<{ command: string; args: readonly string[]; cwd: string }> = []
  const prompts: Array<{ name: string; text: string }> = []
  const events: EventDraft[] = []
  const adapter = codexAdapter({
    configRoot: '/tmp/codex-config',
    launch: async (launch) => {
      launches.push({ command: launch.command, args: launch.args, cwd: launch.cwd })
      return { runner: 'work:pane-1' }
    },
  })

  await startAndObserveTask({
    task,
    state,
    chosen,
    adapter,
    chainIndex: 1,
    pool: 'claude',
    waitedSeconds: 4,
    now: instant(1_799_999_000_000),
    append: async (event) => { events.push(event) },
    sendPrompt: async (name, text) => { prompts.push({ name, text }) },
    observePane: async () => ({ kind: 'closed' }),
  })

  expect(launches).toEqual([{
    command: 'codex',
    args: ['--approve-for-me', '-m', 'gpt-6-luna'],
    cwd: '/tmp/task-workspace',
  }])
  // A Codex row's brief opens with the sandbox's git block, then the row's own brief.
  expect(prompts).toEqual([{ name: String(task.id), text: `${CORE_FRAGMENTS['sandboxed-git']}\n\n${task.brief}` }])
  expect(events.map((event) => event.kind)).toEqual(['task.starting', 'task.start_pane', 'task.started', 'task.abandoned'])
  expect(events[2]).toMatchObject({
    kind: 'task.started', task: task.id, pane: paneId('work:pane-1'),
    chainIndex: 1, pool: 'claude', waitedSeconds: 4,
  })
  expect(events[3]).toMatchObject({ kind: 'task.abandoned', task: task.id, why: 'pane-closed' })
})

/** Start `kind`'s real adapter through the launcher and return the argv Herdr would get after `--`. */
async function launchedArgs(
  adapterFor: typeof codexAdapter,
  agent: ChosenAgent,
  extra: Partial<Parameters<typeof startAndObserveTask>[0]>,
): Promise<readonly string[]> {
  const launches: Array<readonly string[]> = []
  const adapter = adapterFor({
    configRoot: '/tmp/config-root',
    launch: async (launch) => { launches.push(launch.args); return { runner: 'work:pane-1' } },
  })
  await startAndObserveTask({
    task, state, chosen: agent, adapter, now: instant(1_799_999_000_000),
    append: async () => undefined, sendPrompt: async () => undefined,
    observePane: async () => ({ kind: 'closed' }),
    ...extra,
  })
  return launches[0]!
}

it('starts a Claude task with its pool\'s permission mode and settings, after the model and routed effort', async () => {
  expect(await launchedArgs(claudeCodeAdapter, { kind: 'claude', model: 'sonnet', effort: 'high' }, {
    poolAgent: { permissionMode: 'dontAsk', settings: '/etc/positronic/unattended.json' },
    agentRepo: '/agent-repo',
  })).toEqual([
    '--model', 'sonnet', '--effort', 'high', '--permission-mode', 'dontAsk', '--settings', '/etc/positronic/unattended.json',
  ])
})

it('starts a Codex task with write access to the agent repo\'s var, once each, beside the routed effort', async () => {
  expect(await launchedArgs(codexAdapter, { kind: 'codex', model: 'gpt-6-luna', effort: 'high' }, {
    poolAgent: { permissionMode: 'dontAsk' }, agentRepo: '/agent-repo',
  })).toEqual([
    '--approve-for-me', '-m', 'gpt-6-luna', '--add-dir', '/agent-repo/var', '-c', 'model_reasoning_effort="high"',
  ])
})

it('starts a Copilot task with write access to the agent repo\'s var, once each, beside the routed effort', async () => {
  expect(await launchedArgs(copilotAdapter, { kind: 'copilot', model: 'gpt-6-luna', effort: 'medium' }, {
    agentRepo: '/agent-repo',
  })).toEqual([
    '--allow-all-tools', '--model=gpt-6-luna', '--add-dir=/agent-repo/var', '--effort=medium',
  ])
})

it('starts as before when no pool agent, agent repo or effort is known', async () => {
  expect(await launchedArgs(codexAdapter, chosen, {})).toEqual(['--approve-for-me', '-m', 'gpt-6-luna'])
  expect(await launchedArgs(claudeCodeAdapter, { kind: 'claude', model: 'sonnet' }, {})).toEqual(['--model', 'sonnet'])
})

it('records the pane before a failed started-event write so a retry can find or close it', async () => {
  const events: EventDraft[] = []
  let failStarted = true
  let cleanupCalls = 0
  const adapter = codexAdapter({
    configRoot: '/tmp/codex-config',
    launch: async () => ({ runner: 'work:retryable-pane' }),
  })
  await expect(startAndObserveTask({
    task,
    state,
    chosen,
    adapter,
    attempt: 2,
    now: instant(1_799_999_000_000),
    append: async (event) => {
      if (event.kind === 'task.started' && failStarted) {
        failStarted = false
        throw Object.assign(new Error('disk is full'), { code: 'ENOSPC' })
      }
      events.push(event)
    },
    cleanupTask: async () => { cleanupCalls += 1 },
    sendPrompt: async () => undefined,
    observePane: async () => ({ kind: 'open', screen: 'working' }),
  })).rejects.toMatchObject({ code: 'ENOSPC' })
  expect(events).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: 'task.start_pane', pane: paneId('work:retryable-pane'), attempt: 2 }),
    expect.objectContaining({ kind: 'task.start_attempt_failed', code: 'ENOSPC', message: 'disk is full' }),
  ]))
  expect(cleanupCalls).toBe(0)
})

it('keeps the last pane screen a refused start read before its workspace closed', async () => {
  const screen = 'Codex is showing a feature-settings dialog\n› Ask Codex to do anything'
  const events: EventDraft[] = []
  const adapter = codexAdapter({
    configRoot: '/tmp/codex-config',
    launch: async () => { throw Object.assign(new Error('herdr agent start timed out'), { code: 'timeout', screen }) },
  })
  await startAndObserveTask({
    task, state, chosen, adapter, now: instant(1_799_999_000_000),
    append: async (event) => { events.push(event) },
    sendPrompt: async () => undefined,
    observePane: async () => ({ kind: 'closed' }),
  })
  expect(events.filter((event) => event.kind === 'task.start_attempt_failed')).toEqual([
    expect.objectContaining({ message: 'herdr agent start timed out', code: 'timeout', screen }),
  ])
})

it('records a null screen when a refused start read no pane', async () => {
  const events: EventDraft[] = []
  const adapter = codexAdapter({
    configRoot: '/tmp/codex-config',
    launch: async () => { throw new Error('herdr agent start timed out') },
  })
  await startAndObserveTask({
    task, state, chosen, adapter, now: instant(1_799_999_000_000),
    append: async (event) => { events.push(event) },
    sendPrompt: async () => undefined,
    observePane: async () => ({ kind: 'closed' }),
  })
  expect(events.filter((event) => event.kind === 'task.start_attempt_failed')).toEqual([
    expect.objectContaining({ message: 'herdr agent start timed out', screen: null }),
  ])
})

it('prepends the run grounding notice to the selected harness prompt', async () => {
  const prompts: string[] = []
  const grounded: RunState = {
    ...state,
    grounded: { at: instant(1_799_999_000_000), by: { kind: 'human', via: 'cli' } },
  }
  const adapter = codexAdapter({ configRoot: '/tmp/codex-config', launch: async () => ({ runner: 'work:grounded' }) })
  await startAndObserveTask({
    task,
    state: grounded,
    chosen,
    adapter,
    now: instant(1_799_999_000_000),
    append: async () => undefined,
    sendPrompt: async (_name, text) => { prompts.push(text) },
    observePane: async () => ({ kind: 'open', screen: '› Ask Codex to do anything' }),
  })
  expect(prompts).toHaveLength(1)
  expect(prompts[0]).toContain('This run is grounded.')
  expect(prompts[0]).toContain(task.brief)
})

it('does not re-append the same unreadable-pane fault while it remains open', async () => {
  const events: EventDraft[] = []
  const standingFault: Fault = { kind: 'harness-unreachable', detail: 'pi pane is unreadable' }
  const adapter = piAdapter({ configRoot: '/tmp/pi-config', launch: async () => ({ runner: 'work:pane-3' }) })

  await observeTask({
    task,
    state,
    chosen: { kind: 'pi' },
    adapter,
    pane: paneId('work:pane-3'),
    now: instant(1_799_999_000_000),
    standingFault,
    append: async (event) => { events.push(event) },
    observePane: async () => ({ kind: 'open', screen: 'anything' }),
  })

  expect(events).toEqual([])
})

it('holds a Codex usage-limit screen without faulting its runner', async () => {
  const events: EventDraft[] = []
  const fixture = RECORDED_ADAPTER_FIXTURES.find((item) =>
    item.harness === 'codex' && item.operation === 'readiness' &&
    item.expected !== null && 'kind' in item.expected && item.expected.kind === 'usage-limit',
  )
  expect(fixture).toBeDefined()
  if (fixture === undefined) throw new Error('Codex usage-limit screen fixture is missing')
  let paneText = ''
  const adapter = codexAdapter({
    configRoot: '/tmp/codex-config',
    launch: async () => ({ runner: 'work:pane-2' }),
  })
  if (fixture.expected === null || !('kind' in fixture.expected) || fixture.expected.kind !== 'usage-limit') {
    throw new Error('Codex usage-limit screen fixture has the wrong expected result')
  }
  const kit = await runAdapterKit(adapter, {
    discovery: [],
    start: { request: { model: 'gpt-6-luna', cwd: String(task.cwd), args: [task.brief] }, expected: { runner: 'work:pane-2' } },
    readiness: { observation: fixture.input.text, expected: fixture.expected },
    usage: { observation: '', expected: null },
  }, instant(1_799_999_000_000))
  paneText = fixture.input.text

  await startAndObserveTask({
    task,
    state,
    chosen,
    adapter,
    now: instant(1_799_999_000_000),
    runnerFaults: [{ runner: 'pi', fault: 'pi-not-answering' }],
    append: async (event) => { events.push(event) },
    sendPrompt: async () => undefined,
    observePane: async () => ({ kind: 'open', screen: paneText }),
  })

  expect(kit.start.runner).toBe('work:pane-2')
  expect(kit.readiness).toEqual({ kind: 'usage-limit', retryFace: '5:10 AM' })
  expect(events.map((event) => event.kind)).toEqual(['task.starting', 'task.start_pane', 'task.started', 'task.limited'])
  expect(events[3]).toMatchObject({
    kind: 'task.limited', task: task.id, pane: paneId('work:pane-2'), detail: paneText,
    pool: 'codex', resets: expect.any(Number), until: expect.any(Number),
  })
})

it('replays the 6:10 PM Codex limit through the 8:39 PM reset with every pane dead', async () => {
  const events: EventDraft[] = []
  const limitAt = instant(Date.parse('2026-12-11T18:10:00-05:00'))
  const resetAt = instant(Date.parse('2026-12-11T20:39:00-05:00'))
  const limitedTask = task
  const pane = paneId('work:pane-dead')
  const run: RunState = {
    ...state,
    phase: 'dispatching',
    queue: [limitedTask],
  }
  const adapter = codexAdapter({ configRoot: '/tmp/codex-config', launch: async () => ({ runner: String(pane) }) })
  const screen = '■ You’ve hit your usage limit. Upgrade to Pro, or try again at 8:39 PM.'

  await startAndObserveTask({
    task: limitedTask,
    state: run,
    chosen,
    adapter,
    pool: 'codex',
    now: limitAt,
    append: async (event) => { events.push(event) },
    sendPrompt: async () => undefined,
    observePane: async () => ({ kind: 'open', screen }),
  })
  const limited = events.reduce<RunState>(
    (current, event, index) => reduce(current, { ...event, id: eventId(String(index + 1).padStart(12, '0')) } as never),
    run,
  )
  expect(limited.limited).toEqual([{ task: limitedTask.id, until: resetAt, owed: true, since: limitAt, pool: 'codex' }])

  const beforeReset: EventDraft[] = []
  expect(completionOf(limitedTask.id, [], limited, instant(Number(resetAt) - 1))).toEqual({ kind: 'held', reason: 'usage-limit' })
  expect(quietOf(limitedTask.id, limited, instant(Number(resetAt) - 1), false)).toEqual({ kind: 'held-for-limit', until: resetAt })
  await observeTask({
    task: limitedTask, state: limited, chosen, adapter, pane, now: instant(Number(resetAt) - 1),
    alreadyLimited: true,
    append: async (event) => { beforeReset.push(event) },
    observePane: async () => ({ kind: 'closed' }),
  })
  expect(beforeReset).toEqual([])

  const recovered: EventDraft[] = []
  await observeTask({
    task: limitedTask, state: limited, chosen, adapter, pane, now: resetAt,
    append: async (event) => { recovered.push(event) },
    observePane: async () => ({ kind: 'closed' }),
  })

  expect(recovered).toEqual([expect.objectContaining({
    kind: 'task.limit_requeued', task: limitedTask.id, pane,
  })])
  const requeuedState = reduce(limited, { ...recovered[0]!, id: eventId('000000000099') } as never)
  const recent = requeuedState.recent.at(-1)
  const requeued: RunState = recent === undefined ? requeuedState : {
    ...requeuedState,
    recent: [
      { ...recent, at: instant(Number(resetAt) - 500) },
      { ...recent, at: resetAt },
    ],
  }
  expect(requeued.running).toEqual([])
  expect(decide(requeued, resetAt).commands).toContainEqual(expect.objectContaining({ kind: 'start-task', task: limitedTask.id }))
})

it('holds a Claude rate-limit menu as a usage limit too', async () => {
  const events: EventDraft[] = []
  const limitedAt = instant(Date.parse('2026-12-11T18:10:00-05:00'))
  const resetAt = Date.parse('2026-12-11T20:39:00-05:00')
  const claudeTask: Task = { ...task, id: taskId('claude-limited'), agent: { kind: 'claude', model: 'claude-sonnet-4' } }
  const adapter = claudeCodeAdapter({ launch: async () => ({ runner: 'work:pane-claude' }) })
  const menu = [
    'Claude Code',
    'You have hit your usage limit.',
    '/rate-limit-options',
    '  1. Stop and wait for limit to reset',
    '  2. Change account',
    'Continue automatically at 8:39 PM',
  ].join('\n')

  await startAndObserveTask({
    task: claudeTask,
    state,
    chosen: { kind: 'claude', model: 'claude-sonnet-4' },
    adapter,
    now: limitedAt,
    append: async (event) => { events.push(event) },
    sendPrompt: async () => undefined,
    observePane: async () => ({ kind: 'open', screen: menu }),
  })

  expect(events.map((event) => event.kind)).toEqual(['task.starting', 'task.start_pane', 'task.started', 'task.limited'])
  expect(events[3]).toMatchObject({ kind: 'task.limited', task: claudeTask.id, resets: instant(resetAt), until: instant(resetAt) })
})

it('clears a recovered runner fault while preserving other runner faults', async () => {
  const events: EventDraft[] = []
  const adapter = codexAdapter({ configRoot: '/tmp/codex-config', launch: async () => ({ runner: 'work:pane-4' }) })

  await observeTask({
    task,
    state,
    chosen,
    adapter,
    pane: paneId('work:pane-4'),
    now: instant(1_799_999_000_000),
    alreadyFaulted: true,
    runnerFaults: [
      { runner: 'codex', fault: 'codex-usage-limit' },
      { runner: 'pi', fault: 'pi-not-answering' },
    ],
    append: async (event) => { events.push(event) },
    observePane: async () => ({ kind: 'open', screen: '› Ask Codex to do anything' }),
  })

  expect(events).toEqual([expect.objectContaining({
    kind: 'runner.probed', faults: [{ runner: 'pi', fault: 'pi-not-answering' }],
  })])
})

it('leaves the runner model at its own default when the row selects none', async () => {
  const launches: Array<{ args: readonly string[] }> = []
  const adapter = codexAdapter({
    configRoot: '/tmp/codex-config',
    launch: async (launch) => {
      launches.push({ args: launch.args })
      return { runner: 'work:pane-default-model' }
    },
  })
  await startAndObserveTask({
    task,
    state,
    chosen: { kind: 'codex' },
    adapter,
    now: instant(1_799_999_000_000),
    append: async () => undefined,
    sendPrompt: async () => undefined,
    observePane: async () => ({ kind: 'open', screen: '› Ask Codex to do anything' }),
  })
  expect(launches).toEqual([{ args: ['--approve-for-me'] }])
})

it.each([
  { kind: 'codex', adapter: codexAdapter, effortArgs: ['-c', 'model_reasoning_effort="high"'] },
  { kind: 'copilot', adapter: copilotAdapter, effortArgs: ['--effort=high'] },
] as const)('launches $kind with the routed effort after its own model arguments', async ({ kind, adapter, effortArgs }) => {
  const launches: Array<readonly string[]> = []
  await startAndObserveTask({
    task,
    state,
    chosen: { kind, model: 'sonnet', effort: 'high' },
    adapter: adapter({
      configRoot: '/tmp/harness-config',
      launch: async (launch) => { launches.push(launch.args); return { runner: 'work:pane-1' } },
    }),
    now: instant(1_799_999_000_000),
    append: async () => undefined,
    sendPrompt: async () => undefined,
    observePane: async () => ({ kind: 'closed' }),
  })

  expect(launches).toHaveLength(1)
  expect(launches[0]!.slice(-effortArgs.length)).toEqual(effortArgs)
  expect(launches[0]!.join(' ')).toMatch(/sonnet/)
})

it('adds no effort argument for a harness with no effort flag', async () => {
  const launches: Array<readonly string[]> = []
  await startAndObserveTask({
    task,
    state,
    chosen: { kind: 'pi', model: 'qwen', effort: 'high' },
    adapter: piAdapter({
      configRoot: '/tmp/pi-config',
      launch: async (launch) => { launches.push(launch.args); return { runner: 'work:pane-1' } },
    }),
    now: instant(1_799_999_000_000),
    append: async () => undefined,
    sendPrompt: async () => undefined,
    observePane: async () => ({ kind: 'closed' }),
  })

  expect(launches[0]!.join(' ')).not.toMatch(/effort/)
})
