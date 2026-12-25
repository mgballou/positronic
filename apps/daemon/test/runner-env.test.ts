import { expect, it } from 'vitest'

import { questions } from '../../cli/src/install-config.js'
import { herdrTaskRuntime } from '../src/herdr-task.js'
import { EMPTY_RUN_STATE } from '../../../packages/deciding/src/event.js'
import { absPath, costPerPoint, dollars, duration, instant, mins, percent, taskId, zone } from '../../../packages/deciding/src/index.js'
import type { EventDraft, RunSeed, RunState, Task } from '../../../packages/deciding/src/index.js'
import type { ChosenAgent } from '../../../packages/deciding/src/task-agent.js'
import { opencodeAdapter } from '../../../packages/deciding/src/adapters/opencode.js'
import { startAndObserveTask } from '../src/supervise.js'
import { taskAdaptersFor } from '../src/main.js'

const task: Task = {
  id: taskId('runner-env-task'),
  budget: dollars(5),
  minutes: duration(20),
  lock: null,
  brief: 'Start with the configured runner environment.',
  cwd: absPath('/tmp/runner-env-workspace'),
  agent: { kind: 'opencode', model: 'openai/gpt-6' },
}
const seed: RunSeed = {
  zone: zone('America/New_York'), rate: costPerPoint(0.39), ceiling: percent(85), deadline: null,
  concurrency: 1, idleSpan: mins(20), refill: false, recapWait: mins(10),
}
const state: RunState = EMPTY_RUN_STATE(seed)

it('passes an OpenCode runner env through supervise into the harness launch', async () => {
  const launches: Array<{ env: Readonly<Record<string, string>> }> = []
  const events: EventDraft[] = []
  const chosen: ChosenAgent = {
    kind: 'opencode', model: 'openai/gpt-6', env: { OPENAI_API_KEY: 'runner-key' },
  }
  const adapter = opencodeAdapter({
    launch: async (launch) => { launches.push({ env: launch.env }); return { runner: 'work:pane-1' } },
  })

  await startAndObserveTask({
    task, state, chosen, adapter, now: instant(1_799_999_000_000),
    append: async (event) => { events.push(event) },
    sendPrompt: async () => undefined,
    observePane: async () => ({ kind: 'closed' }),
  })

  expect(launches).toEqual([{
    env: {
      OPENAI_API_KEY: 'runner-key',
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ model: 'openai/gpt-6' }),
    },
  }])
  expect(events.map((event) => event.kind)).toEqual(['task.starting', 'task.start_pane', 'task.started', 'prompt.putting', 'prompt.sent', 'task.abandoned'])
})

it('builds daemon task and run adapters without a Positronic config-root override', async () => {
  const answers = ['nova', '/tmp/nova', 'opencode', '', '']
  const config = await questions(async () => answers.shift()!, '/tmp/home')
  const launches: Array<{ env: Readonly<Record<string, string>> }> = []
  const adapters = taskAdaptersFor(config, async (launch) => {
    launches.push({ env: launch.env })
    return { runner: 'work:pane-1' }
  })
  await adapters.opencode!.start({ model: 'openai/gpt-6', cwd: '/tmp/nova', args: [] })
  expect(launches[0]?.env).toEqual({ OPENCODE_CONFIG_CONTENT: JSON.stringify({ model: 'openai/gpt-6' }) })
})

it('passes the harness launch env to Herdr workspace create --env', async () => {
  const answers = ['nova', '/tmp/nova', 'opencode', '', '']
  const config = await questions(async () => answers.shift()!, '/tmp/home')
  const calls: string[][] = []
  const runtime = herdrTaskRuntime(config, (_program, args) => {
    calls.push(args)
    if (args.includes('create')) {
      return JSON.stringify({ result: { workspace_id: 'workspace-1', root_pane: { pane_id: 'pane-1' } } })
    }
    return '{}'
  })

  await runtime.launch({
    name: 'runner-env-task', attempt: 1, harness: 'opencode', command: 'opencode', args: [],
    env: { OPENAI_API_KEY: 'runner-key' }, cwd: '/tmp/nova',
  })

  const create = calls.find((args) => args.includes('create'))
  expect(create).toContain('--env')
  expect(create).toContain('OPENAI_API_KEY=runner-key')
  expect(create?.join(' ')).not.toMatch(/(?:CLAUDE_CONFIG_DIR|CODEX_HOME|CURSOR_CONFIG_DIR|COPILOT_HOME|OPENCODE_CONFIG_DIR|PI_CODING_AGENT_DIR)=/)
})
