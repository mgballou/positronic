import { expect, it } from 'vitest'

import { paneId } from '../../../packages/deciding/src/index.js'
import { questions } from '../../cli/src/install-config.js'
import { herdrTaskRuntime } from '../src/herdr-task.js'

it('addresses the prompt to the stable agent name, not the terminal pane', async () => {
  const answers = ['nova', '/tmp/nova', 'codex', '', '']
  const config = await questions(async () => answers.shift()!, '/tmp/home')
  const calls: Array<{ program: string; args: string[] }> = []
  const runtime = herdrTaskRuntime(config, (program, args) => {
    calls.push({ program, args })
    return '{}'
  })

  await runtime.sendPrompt('selected-task', 'Run the selected task brief.')

  expect(calls).toEqual([{
    program: 'herdr',
    args: ['--session', 'nova', 'agent', 'prompt', 'selected-task', 'Run the selected task brief.'],
  }])
})

it('recovers a named Herdr agent after the task-start record was not appended', async () => {
  const answers = ['nova', '/tmp/nova', 'codex', '', '']
  const config = await questions(async () => answers.shift()!, '/tmp/home')
  const calls: string[][] = []
  let launched = false
  const runtime = herdrTaskRuntime(config, (_program, args) => {
    calls.push(args)
    if (args.includes('list')) return JSON.stringify({ result: { agents: launched ? [{ name: 'task-1', pane_id: 'pane-1' }] : [] } })
    if (args.includes('get')) return JSON.stringify({ result: { agent: { pane_id: 'pane-1' } } })
    if (args.includes('create')) { launched = true; return JSON.stringify({ result: { workspace_id: 'workspace-1', root_pane: { pane_id: 'pane-1' } } }) }
    return JSON.stringify({ result: {} })
  })
  const request = { name: 'task-1', attempt: 1, harness: 'codex' as const, command: 'codex', args: [], env: {}, cwd: '/tmp/nova' }
  expect(await runtime.launch(request)).toEqual({ runner: 'pane-1' })
  expect(await runtime.launch({ ...request, attempt: 2 })).toEqual({ runner: 'pane-1' })
  expect(calls.filter((args) => args.includes('create'))).toHaveLength(1)
})

// a refused start keeps the last pane screen, read before the workspace closes.
it('keeps the pane screen on a refused start, read before the workspace closes', async () => {
  const answers = ['nova', '/tmp/nova', 'codex', '', '']
  const config = await questions(async () => answers.shift()!, '/tmp/home')
  const calls: string[][] = []
  const runtime = herdrTaskRuntime(config, (_program, args) => {
    calls.push(args)
    if (args.includes('create')) return JSON.stringify({ result: { workspace_id: 'workspace-1', root_pane: { pane_id: 'pane-1' } } })
    if (args.includes('start')) throw new Error('agent did not become ready within 30000ms')
    if (args.includes('read')) return JSON.stringify({ result: { text: 'Sign in to continue' } })
    return JSON.stringify({ result: {} })
  })
  const request = { name: 'task-1', attempt: 1, harness: 'codex' as const, command: 'codex', args: [], env: {}, cwd: '/tmp/nova' }

  await expect(runtime.launch(request)).rejects.toMatchObject({ message: 'agent did not become ready within 30000ms', screen: 'Sign in to continue' })
  const read = calls.findIndex((args) => args.includes('read'))
  const closed = calls.findIndex((args) => args.includes('close'))
  expect(read).toBeGreaterThan(-1)
  expect(read).toBeLessThan(closed)
})

it('carries a null screen when the refused pane cannot be read', async () => {
  const answers = ['nova', '/tmp/nova', 'codex', '', '']
  const config = await questions(async () => answers.shift()!, '/tmp/home')
  const runtime = herdrTaskRuntime(config, (_program, args) => {
    if (args.includes('create')) return JSON.stringify({ result: { workspace_id: 'workspace-1', root_pane: { pane_id: 'pane-1' } } })
    if (args.includes('start')) throw new Error('pane_not_found')
    if (args.includes('read')) throw new Error('pane is gone')
    return JSON.stringify({ result: {} })
  })
  const request = { name: 'task-1', attempt: 1, harness: 'codex' as const, command: 'codex', args: [], env: {}, cwd: '/tmp/nova' }

  await expect(runtime.launch(request)).rejects.toMatchObject({ message: 'pane_not_found', screen: null })
})

it('does not call an agent idle when Herdr cannot say how it is', async () => {
  const answers = ['nova', '/tmp/nova', 'codex', '', '']
  const config = await questions(async () => answers.shift()!, '/tmp/home')
  let status: string | undefined = 'idle'
  const runtime = herdrTaskRuntime(config, (_program, args) => {
    if (args.includes('list')) return JSON.stringify({ result: { panes: [{ pane_id: 'pane-1' }] } })
    if (args.includes('read')) return JSON.stringify({ result: { text: 'Compiling' } })
    if (status === undefined) throw new Error('herdr did not answer')
    return JSON.stringify({ result: { agent: { agent_status: status } } })
  })
  expect(await runtime.observePane(paneId('pane-1'), 'task-1')).toEqual({ kind: 'open', screen: 'Compiling', working: false })
  status = undefined
  expect(await runtime.observePane(paneId('pane-1'), 'task-1')).not.toHaveProperty('working')
})
