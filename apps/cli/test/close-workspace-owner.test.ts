import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { paneId } from '@positronic/deciding'
import type { HerdrRun } from '@positronic/runtime'
import { describe, expect, it } from 'vitest'

import { herdrTaskRuntime } from '../src/herdr-task.js'
import { questions } from '../src/install-config.js'

/**
 * A pane or workspace id says nothing about who holds it: after a Herdr restore the id a task ran
 * in can hold another task. `closeWorkspace` closes only what Herdr still names as the task's, by
 * the agent's name or else the workspace's label.
 */

const session = (value: string) => ({ agent: 'codex', kind: 'session', source: 'codex', value })
type Pane = { readonly terminal_id?: string; readonly pane_id: string; readonly workspace_id?: string }
type Agent = Pane & { readonly name?: string; readonly agent_session?: string | ReturnType<typeof session> }
type Workspace = { readonly workspace_id: string; readonly label?: string }
type World = { panes: Pane[]; agents: Agent[]; workspaces: Workspace[] }

const PANE = paneId('w1:p1')

/** The task in workspace `w1`, its pane the root one, as `launch` leaves it. */
const held = (task: string): World => ({
  panes: [{ pane_id: 'w1:p1', workspace_id: 'w1' }],
  agents: [{ name: task, pane_id: 'w1:p1', workspace_id: 'w1' }],
  workspaces: [{ workspace_id: 'w1', label: task }],
})

async function runtime(initial: World, launchDir?: string) {
  const answers = ['night-instance', '/tmp/night-instance', 'claude', 'codex', '']
  const config = await questions(async () => answers.shift() ?? '', '/tmp/night-home')
  const world = { now: initial }
  const closed: string[] = []
  const faults = new Map<string, Error>()
  const run: HerdrRun = (_program, args) => {
    const [area, action, target] = args.slice(2)
    const fault = faults.get(`${area} ${action}`)
    if (fault !== undefined) throw fault
    if (action === 'list') {
      const key = `${area}s` as keyof World
      return JSON.stringify({ result: { [key]: world.now[key] } })
    }
    if (area === 'workspace' && action === 'create') {
      return JSON.stringify({ result: { workspace: { workspace_id: 'w1' }, root_pane: { pane_id: 'w1:p1' } } })
    }
    if (action === 'close') closed.push(`${area} ${target}`)
    return '{}'
  }
  const restart = () => herdrTaskRuntime(config, run, undefined, launchDir)
  return { herdr: restart(), restart, world, closed, faults }
}

describe('closing a finished task with no remembered workspace', () => {
  it('leaves open the pane id that now holds a second task', async () => {
    const { herdr, closed } = await runtime(held('beta-row'))
    await herdr.closeWorkspace('alpha-row', PANE)
    expect(closed).toEqual([])
  })

  it('leaves open a pane with no agent in another task\'s workspace', async () => {
    const { herdr, closed } = await runtime({ ...held('beta-row'), agents: [] })
    await herdr.closeWorkspace('alpha-row', PANE)
    expect(closed).toEqual([])
  })

  it('leaves open a second task\'s pane inside a workspace still labelled for the finished one', async () => {
    const world = held('beta-row')
    const { herdr, closed } = await runtime({ ...world, workspaces: [{ workspace_id: 'w1', label: 'alpha-row' }] })
    await herdr.closeWorkspace('alpha-row', PANE)
    expect(closed).toEqual([])
  })

  it('closes a pane whose agent has the task\'s name, whatever its workspace is called', async () => {
    const { herdr, closed } = await runtime({ ...held('alpha-row'), workspaces: [{ workspace_id: 'w1', label: 'renamed' }] })
    await herdr.closeWorkspace('alpha-row', PANE)
    expect(closed).toEqual(['pane w1:p1'])
  })

  it('closes a pane whose agent is gone from the task\'s own workspace', async () => {
    const { herdr, closed } = await runtime({ ...held('alpha-row'), agents: [] })
    await herdr.closeWorkspace('alpha-row', PANE)
    expect(closed).toEqual(['pane w1:p1'])
  })

  it('does nothing for a pane Herdr no longer lists', async () => {
    const { herdr, closed } = await runtime({ panes: [], agents: [], workspaces: [] })
    await herdr.closeWorkspace('alpha-row', PANE)
    expect(closed).toEqual([])
  })

  it.each([
    ['the pane names no workspace', { panes: [{ pane_id: 'w1:p1' }], agents: [] }],
    ['its workspace is not listed', { workspaces: [], agents: [] }],
    ['its workspace has no label', { workspaces: [{ workspace_id: 'w1' }], agents: [] }],
  ] satisfies Array<[string, Partial<World>]>)('leaves the pane open and fails, to be tried again, when %s', async (_why, change) => {
    const { herdr, closed } = await runtime({ ...held('alpha-row'), ...change })
    await expect(herdr.closeWorkspace('alpha-row', PANE)).rejects.toThrow('cannot tell who holds pane w1:p1')
    expect(closed).toEqual([])
  })

  it.each(['pane list', 'agent list', 'workspace list'])('leaves the pane open and fails when `%s` fails', async (call) => {
    const { herdr, closed, faults } = await runtime({ ...held('alpha-row'), agents: [] })
    faults.set(call, new Error('herdr: socket refused'))
    await expect(herdr.closeWorkspace('alpha-row', PANE)).rejects.toThrow('socket refused')
    expect(closed).toEqual([])
  })

  it('leaves the pane open on a retry once a restore has given its id to a second task', async () => {
    const { herdr, world, closed, faults } = await runtime(held('alpha-row'))
    faults.set('pane close', new Error('herdr: socket refused'))
    await expect(herdr.closeWorkspace('alpha-row', PANE)).rejects.toThrow('socket refused')

    faults.clear()
    world.now = held('beta-row')
    await herdr.closeWorkspace('alpha-row', PANE)
    expect(closed).toEqual([])
  })
})

const launched = async (identity: Partial<Agent> = {}, launchDir?: string) => {
  const initial = held('alpha-row')
  const terminal = identity.terminal_id
  if (terminal) initial.panes = initial.panes.map(pane => ({ ...pane, terminal_id: terminal }))
  initial.agents = initial.agents.map(agent => ({ ...agent, ...identity }))
  const stub = await runtime(initial, launchDir)
  await stub.herdr.launch({ name: 'alpha-row', harness: 'codex', cwd: '/tmp', command: 'codex', args: [], env: {} })
  return stub
}

describe('restoring launch ownership from disk', () => {
  it.each<Partial<Agent>>([
    { agent_session: session('first'), terminal_id: 'old' },
    { agent_session: 'first' },
    { terminal_id: 'old' },
  ])('spares a replacement and closes the original with identity %j', async identity => {
    const dir = await mkdtemp(join(tmpdir(), 'positronic-launches-'))
    try {
      const { restart, world, closed } = await launched(identity, dir)
      const original = world.now
      const pane = { pane_id: 'w1:p1', workspace_id: 'w1', terminal_id: 'new' }
      world.now = {
        ...original, panes: [pane], agents: [{ ...pane, name: 'alpha-row', agent_session: session('other') }],
      }
      await restart().closeWorkspace('alpha-row', PANE)
      expect(closed).toEqual([])

      world.now = original
      await restart().closeWorkspace('alpha-row', PANE)
      expect(closed).toEqual(['workspace w1'])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('matching Herdr session objects', () => {
  it.each([
    { pane_id: 'w2:p2', workspace_id: 'w2', expected: 'pane w2:p2' },
    { pane_id: 'w1:p1', workspace_id: 'w1', expected: 'workspace w1' },
  ])('follows the same session to a new terminal on $pane_id', async ({ pane_id, workspace_id, expected }) => {
    const { herdr, world, closed } = await launched({ agent_session: session('first'), terminal_id: 'old' })
    const pane = { pane_id, workspace_id, terminal_id: 'restored' }
    world.now = {
      panes: [pane], agents: [{ ...pane, name: 'alpha-row', agent_session: session('first') }],
      workspaces: [{ workspace_id, label: 'alpha-row' }],
    }
    await herdr.closeWorkspace('alpha-row', PANE)
    expect(closed).toEqual([expected])
  })

  it.each(['value', 'source', 'kind'])('spares a run in the same terminal when session %s changes', async field => {
    const { herdr, world, closed } = await launched({ agent_session: session('first'), terminal_id: 'same' })
    world.now.agents = world.now.agents.map(agent => ({ ...agent, agent_session: { ...session('first'), [field]: 'other' } }))
    await herdr.closeWorkspace('alpha-row', PANE)
    expect(closed).toEqual([])
  })

  it('does not fall back to the terminal for an incomplete launch session', async () => {
    const { herdr, closed } = await launched({ agent_session: session(''), terminal_id: 'same' })
    await herdr.closeWorkspace('alpha-row', PANE)
    expect(closed).toEqual([])
  })
})
describe('identifying a particular run before cleanup', () => {
  it.each(['agent_session', 'terminal_id'])('spares a rerun with a different %s even in the original workspace', async field => {
    const { herdr, world, closed } = await launched({ [field]: 'first' })
    if (field === 'terminal_id') world.now.panes = world.now.panes.map(pane => ({ ...pane, terminal_id: 'second' }))
    world.now.agents = world.now.agents.map(agent => ({ ...agent, [field]: 'second' }))
    await herdr.closeWorkspace('alpha-row', PANE)
    expect(closed).toEqual([])
  })

  it('does not close a same-name replacement when cleanup has no pane argument', async () => {
    const { herdr, world, closed } = await launched({ agent_session: 'first' })
    world.now.agents = world.now.agents.map(agent => ({ ...agent, agent_session: 'second' }))
    await herdr.closeWorkspace('alpha-row')
    expect(closed).toEqual([])
  })

  it('leaves a moved agent alone when only its name matches', async () => {
    const { herdr, world, closed } = await launched({ agent_session: 'first' })
    world.now.panes = [{ pane_id: 'w1:p2', workspace_id: 'w1' }]
    world.now.agents = [{ pane_id: 'w1:p2', workspace_id: 'w1', name: 'alpha-row', agent_session: 'second' }]
    await herdr.closeWorkspace('alpha-row', PANE)
    expect(closed).toEqual([])
  })

  it.each(['w2', undefined])('follows a matching terminal with pane workspace %s when the old pane disappears', async (workspace) => {
    const { herdr, world, closed } = await launched({ terminal_id: 'original' })
    const moved = { pane_id: 'w2:p2' }
    world.now = {
      panes: [workspace === undefined ? moved : { ...moved, workspace_id: workspace }],
      agents: [{ ...moved, workspace_id: 'w2', name: 'alpha-row', terminal_id: 'original' }],
      workspaces: [{ workspace_id: 'w2', label: 'alpha-row' }],
    }
    await herdr.closeWorkspace('alpha-row', PANE)
    expect(closed).toEqual(['pane w2:p2'])
  })

  it('leaves ambiguous matches open', async () => {
    const { herdr, world, closed } = await launched({ agent_session: 'first' })
    const extra = { pane_id: 'w1:p2', workspace_id: 'w1' }
    world.now.panes.push(extra)
    world.now.agents.push({ ...extra, name: 'alpha-row', agent_session: 'first' })
    await herdr.closeWorkspace('alpha-row', PANE)
    expect(closed).toEqual([])
  })

  it('does not trust the label when the named agent loses its session', async () => {
    const { herdr, world, closed } = await launched({ agent_session: 'first' })
    world.now = held('alpha-row')
    await herdr.closeWorkspace('alpha-row', PANE)
    expect(closed).toEqual([])
  })

  it('never substitutes a second launch on the same pane for the first', async () => {
    const { herdr, world, closed } = await launched({ agent_session: 'first' })
    world.now.agents = world.now.agents.map(agent => ({ ...agent, agent_session: 'second' }))
    await herdr.launch({ name: 'alpha-row', harness: 'codex', cwd: '/tmp', command: 'codex', args: [], env: {} })
    // Either launch could be retiring, even if the original session is visible again.
    world.now.agents = world.now.agents.map(agent => ({ ...agent, agent_session: 'first' }))
    await herdr.closeWorkspace('alpha-row', PANE)
    expect(closed).toEqual([])
  })

  it('leaves a replacement workspace with the old label but no original pane open', async () => {
    const { herdr, world, closed } = await launched({ agent_session: 'first' })
    world.now.agents = []
    world.now.panes = [{ pane_id: 'w1:p2', workspace_id: 'w1' }]
    await herdr.closeWorkspace('alpha-row', PANE)
    expect(closed).toEqual([])
  })
})

describe('closing a finished task with a remembered workspace', () => {
  it('closes the original unnamed pane after its workspace is renamed', async () => {
    const { herdr, world, closed } = await launched({ agent_session: 'first' })
    world.now.agents = []
    world.now.workspaces = [{ workspace_id: 'w1', label: 'renamed' }]
    await herdr.closeWorkspace('alpha-row', PANE)
    expect(closed).toEqual(['pane w1:p1'])
  })

  it.each([PANE, undefined])('closes only the matched pane without its workspace id (argument %s)', async (pane) => {
    const { herdr, world, closed } = await launched()
    world.now.panes = [{ pane_id: 'w1:p1' }]
    await herdr.closeWorkspace('alpha-row', pane)
    expect(closed).toEqual(['pane w1:p1'])
  })

  it('leaves the matched pane open when both rows report conflicting workspace ids', async () => {
    const { herdr, world, closed } = await launched()
    world.now.agents = [{ name: 'alpha-row', pane_id: 'w1:p1', workspace_id: 'w2' }]
    await herdr.closeWorkspace('alpha-row', PANE)
    expect(closed).toEqual([])
  })

  it('leaves an unnamed pane open in a renamed workspace when its workspace id is absent', async () => {
    const { herdr, world, closed } = await launched()
    world.now.panes = [{ pane_id: 'w1:p1' }]
    world.now.agents = []
    world.now.workspaces = [{ workspace_id: 'w1', label: 'renamed' }]
    await herdr.closeWorkspace('alpha-row', PANE)
    expect(closed).toEqual([])
  })

  it('closes the workspace while it is still the task\'s', async () => {
    const { herdr, closed } = await launched()
    await herdr.closeWorkspace('alpha-row', PANE)
    expect(closed).toEqual(['workspace w1'])
  })

  it('leaves the workspace and pane ids open once they hold a second task', async () => {
    const { herdr, world, closed } = await launched()
    world.now = held('beta-row')
    await herdr.closeWorkspace('alpha-row', PANE)
    expect(closed).toEqual([])
  })

  it('leaves a remembered workspace that holds a second task, with no pane to go by', async () => {
    const { herdr, world, closed } = await launched()
    world.now = held('beta-row')
    await herdr.closeWorkspace('alpha-row')
    expect(closed).toEqual([])
  })

  it('counts a workspace Herdr no longer lists as closed, with no pane to go by', async () => {
    const { herdr, world, closed } = await launched()
    world.now = { panes: [], agents: [], workspaces: [] }
    await herdr.closeWorkspace('alpha-row')
    expect(closed).toEqual([])
  })

  it('closes only its own pane when another named agent shares the workspace', async () => {
    const { herdr, world, closed } = await launched()
    const own = held('alpha-row')
    world.now = {
      ...own,
      panes: [...own.panes, { pane_id: 'w1:p2', workspace_id: 'w1' }],
      agents: [...own.agents, { name: 'beta-row', pane_id: 'w1:p2', workspace_id: 'w1' }],
    }
    await herdr.closeWorkspace('alpha-row', PANE)
    expect(closed).toEqual(['pane w1:p1'])
  })

  it('closes the pane of a task whose workspace was renamed', async () => {
    const { herdr, world, closed } = await launched()
    world.now = { ...held('alpha-row'), workspaces: [{ workspace_id: 'w1', label: 'renamed' }] }
    await herdr.closeWorkspace('alpha-row', PANE)
    expect(closed).toEqual(['pane w1:p1'])
  })
})

describe('closing a finished task when Herdr drops workspace ids from its rows', () => {
  const own = { pane_id: 'w1:p1', terminal_id: 'original' }
  const second = { pane_id: 'w1:p2', terminal_id: 'second' }

  it.each([PANE, undefined])('closes only its own pane beside one it cannot place (argument %s)', async (pane) => {
    const { herdr, world, closed } = await launched({ terminal_id: 'original' })
    world.now = { ...held('alpha-row'), panes: [own, second], agents: [] }
    await herdr.closeWorkspace('alpha-row', pane)
    expect(closed).toEqual(['pane w1:p1'])
  })

  it('leaves both panes open when handoff cleanup has only the workspace label', async () => {
    const { herdr, world, closed } = await launched()
    world.now = { ...held('alpha-row'), panes: [{ pane_id: 'w1:p1' }, { pane_id: 'w1:p2' }], agents: [] }
    await herdr.closeWorkspace('alpha-row')
    expect(closed).toEqual([])
  })

  it('closes only its own pane when just the second pane has no workspace id', async () => {
    const { herdr, world, closed } = await launched({ terminal_id: 'original' })
    world.now.panes.push(second)
    await herdr.closeWorkspace('alpha-row', PANE)
    expect(closed).toEqual(['pane w1:p1'])
  })

  it('closes the workspace when the second pane\'s agent places it in another one', async () => {
    const { herdr, world, closed } = await launched({ terminal_id: 'original' })
    const elsewhere = { pane_id: 'w2:p1', terminal_id: 'second' }
    world.now.panes.push(elsewhere)
    world.now.agents.push({ ...elsewhere, workspace_id: 'w2', name: 'beta-row' })
    await herdr.closeWorkspace('alpha-row', PANE)
    expect(closed).toEqual(['workspace w1'])
  })

  it('looks for the pane of an agent it cannot place when it has only the label to go by', async () => {
    const { herdr, world, closed } = await launched()
    const own = held('alpha-row')
    world.now = {
      ...own, panes: [...own.panes, { pane_id: 'w1:p2', workspace_id: 'w1' }], agents: [{ name: 'beta-row', pane_id: 'w1:p2' }],
    }
    await herdr.closeWorkspace('alpha-row')
    expect(closed).toEqual(['pane w1:p1'])
  })
})
