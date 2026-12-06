/**
 * **The chosen agent's `envFile` then `settings` reach the adapter as `sourceFiles`**
 *. Paths only, in that order, absent when the agent
 * names neither.
 */
import { expect, it } from 'vitest'

import { EMPTY_RUN_STATE } from '../../../packages/deciding/src/event.js'
import { absPath, costPerPoint, dollars, duration, instant, mins, percent, taskId, zone } from '../../../packages/deciding/src/index.js'
import type { RunSeed, RunState, Task } from '../../../packages/deciding/src/index.js'
import { HARNESS_ADAPTERS } from '../../../packages/deciding/src/adapters/registry.js'
import type { ChosenAgent } from '../../../packages/deciding/src/task-agent.js'
import { sourceFilesFor } from '../../../packages/deciding/src/task-agent.js'
import { startAndObserveTask } from '../src/supervise.js'

const task: Task = {
  id: taskId('source-files-task'), budget: dollars(5), minutes: duration(20), lock: null,
  brief: 'Start with sourced files.', cwd: absPath('/tmp/source-files'), agent: { kind: 'claude', model: 'relay-5.3' },
}
const seed: RunSeed = {
  zone: zone('America/New_York'), rate: costPerPoint(0.39), ceiling: percent(85), deadline: null,
  concurrency: 1, idleSpan: mins(20), refill: false, recapWait: mins(10),
}
const state: RunState = EMPTY_RUN_STATE(seed)

const launchedWith = async (chosen: ChosenAgent) => {
  const launches: Array<{ sourceFiles?: readonly string[] }> = []
  await startAndObserveTask({
    task, state, chosen, now: instant(1_799_999_000_000),
    adapter: HARNESS_ADAPTERS['claude-code']({
      configRoot: '/tmp/claude-config',
      launch: async (launch) => { launches.push(launch); return { runner: 'work:pane-1' } },
    }),
    append: async () => undefined, sendPrompt: async () => undefined, observePane: async () => ({ kind: 'closed' }),
  })
  return launches
}

it('passes envFile then settings to the harness launch, in that order', async () => {
  const [launch] = await launchedWith({ kind: 'claude', model: 'relay-5.3', envFile: '/etc/gateway.env', settings: '/etc/status.env' })
  expect(launch!.sourceFiles).toEqual(['/etc/gateway.env', '/etc/status.env'])
})

it('passes only the one the agent names', async () => {
  expect((await launchedWith({ kind: 'claude', settings: '/etc/status.env' }))[0]!.sourceFiles).toEqual(['/etc/status.env'])
  expect((await launchedWith({ kind: 'claude', envFile: '/etc/gateway.env' }))[0]!.sourceFiles).toEqual(['/etc/gateway.env'])
})

it('leaves sourceFiles off the launch when the agent names neither', async () => {
  const [launch] = await launchedWith({ kind: 'claude', model: 'claude-opus-5' })
  expect(Object.hasOwn(launch!, 'sourceFiles')).toBe(false)
})

it('sourceFilesFor is pure and never reads a file', () => {
  expect(sourceFilesFor({ envFile: '/nope/missing.env', settings: '/nope/s.env' })).toEqual(['/nope/missing.env', '/nope/s.env'])
  expect(sourceFilesFor({})).toEqual([])
})
