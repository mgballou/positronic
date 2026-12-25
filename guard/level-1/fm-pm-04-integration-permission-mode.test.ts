/**
 * **FM-PM-04: an integration loads without its permission mode, allowlist or
 * trust entries.**
 *
 * A Claude pool's `agent` names the mode its unattended panes start in and the
 * settings file that holds their allowlist. A pane that starts without them, or
 * in a folder its login never trusted, stops at its first tool call or at the
 * trust dialog with nobody there. The rules: the flags reach the pane; the
 * launcher refuses a pane whose argv, allowlist or trust entry is not what the
 * pool names; and the daemon holds such a row before it takes a pane, then
 * starts it once the files are there.
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { herdrTaskRuntime } from '../../apps/cli/src/herdr-task.js'
import { questions, writeConfig } from '../../apps/cli/src/install-config.js'
import { withoutStopTimes } from '../../apps/daemon/test/support/no-stop-time.js'
import type { InstallConfig } from '../../apps/cli/src/install-config.js'
import { boot } from '../../apps/daemon/src/main.js'
import type { DaemonSession } from '../../apps/daemon/src/main.js'
import type { HarnessLaunch } from '../../packages/deciding/src/adapters/harness.js'
import { PoolAgentConfig } from '../../packages/deciding/src/config.js'
import { argsFor } from '../../packages/deciding/src/task-agent.js'
import { machineLocks } from '../../packages/locks/src/index.js'

describe('FM-PM-04: a Claude pool starts with its explicit permission mode and settings', () => {
  it('rejects bypass mode and passes the configured safe mode and allowlist to Claude', () => {
    expect(PoolAgentConfig.safeParse({ permissionMode: 'bypassPermissions' }).success).toBe(false)
    expect(PoolAgentConfig.safeParse({ permissionMode: 'dontAsk', settings: '/tmp/allowlist.json' }).success).toBe(true)
    expect(argsFor('claude', {}, undefined, { permissionMode: 'dontAsk', settings: '/tmp/allowlist.json' })).toEqual([
      '--permission-mode',
      'dontAsk',
      '--settings',
      '/tmp/allowlist.json',
    ])
  })
})

const ALLOWLIST = JSON.stringify({ permissions: { allow: ['Bash(git status)', 'Read'] } })

/** A herdr stand-in for the launcher: it records each call and hands back one pane. */
const fakeHerdr = () => {
  const calls: string[][] = []
  const run = (_program: string, args: readonly string[]): string => {
    calls.push([...args])
    if (args.includes('workspace') && args.includes('create')) {
      return '{"result":{"workspace":{"workspace_id":"w1"},"root_pane":{"pane_id":"w1:p1"}}}'
    }
    if (args.includes('agent') && args.includes('list')) return '{"result":{"agents":[]}}'
    return '{}'
  }
  const opened = () => calls.some((args) => args.includes('workspace') && args.includes('create'))
  const started = () => calls.find((args) => args.includes('agent') && args.includes('start'))
  return { calls, run, opened, started }
}

let scratch = ''
let home = ''
let instance = ''
let cwd = ''
let allowlist = ''
let config: InstallConfig

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'positronic-fm-pm-04-'))
  home = join(scratch, 'home')
  instance = join(scratch, 'instance')
  cwd = join(scratch, 'work')
  allowlist = join(scratch, 'unattended.json')
  await Promise.all([mkdir(home), mkdir(join(instance, 'queue', 'night'), { recursive: true }), mkdir(cwd)])
  const answers = ['nova', instance, 'claude', 'claude', 'night@00:00-23:59']
  config = withoutStopTimes(await questions(async () => answers.shift()!, home))
})
afterEach(async () => {
  await rm(scratch, { recursive: true, force: true })
})

const login = () => join(home, '.claude.json')
const trusted = async (folder: string): Promise<boolean> => {
  const state = JSON.parse(await readFile(login(), 'utf8')) as { projects?: Record<string, { hasTrustDialogAccepted?: boolean }> }
  return state.projects?.[folder]?.hasTrustDialogAccepted === true
}

describe('FM-PM-04: the launcher starts a Claude pane only with the mode, allowlist and trust its pool names', () => {
  const POOL = () => ({ permissionMode: 'dontAsk' as const, settings: allowlist })
  const launch = (args: readonly string[]): HarnessLaunch => ({
    name: 'unattended-row', attempt: 1, harness: 'claude-code', command: 'claude', args, env: {}, cwd, poolAgent: POOL(),
  })
  const FLAGS = () => argsFor('claude', { model: 'sonnet' }, undefined, POOL())

  it('starts the pane with both flags once the allowlist and login are there, and records trust first', async () => {
    await writeFile(allowlist, ALLOWLIST)
    await writeFile(login(), '{}\n')
    const herdr = fakeHerdr()
    await herdrTaskRuntime(config, herdr.run, home).launch(launch(FLAGS()))
    const rest = herdr.started()!.slice(herdr.started()!.indexOf('--') + 1)
    expect(rest).toEqual(['--model', 'sonnet', '--permission-mode', 'dontAsk', '--settings', allowlist])
    expect(await trusted(cwd)).toBe(true)
  })

  it('refuses a launch whose argv lost the pool\'s permission mode, before any workspace opens', async () => {
    await writeFile(allowlist, ALLOWLIST)
    await writeFile(login(), '{}\n')
    const herdr = fakeHerdr()
    const dropped = FLAGS().filter((arg, index, all) => arg !== '--permission-mode' && all[index - 1] !== '--permission-mode')
    await expect(herdrTaskRuntime(config, herdr.run, home).launch(launch(dropped)))
      .rejects.toThrow(/^pane-agent: .*no --permission-mode; the pool names dontAsk/)
    expect(herdr.opened()).toBe(false)
  })

  it('refuses a launch whose allowlist is missing or names no permissions.allow list', async () => {
    await writeFile(login(), '{}\n')
    const herdr = fakeHerdr()
    const runtime = herdrTaskRuntime(config, herdr.run, home)
    await expect(runtime.launch(launch(FLAGS()))).rejects.toThrow(/^pane-agent: .*allowlist .* is missing or unreadable/)
    await writeFile(allowlist, JSON.stringify({ statusLine: { type: 'command' } }))
    await expect(runtime.launch(launch(FLAGS()))).rejects.toThrow(/^pane-agent: .*names no permissions\.allow list/)
    expect(herdr.opened()).toBe(false)
  })

  it('refuses a launch whose login cannot hold the folder\'s trust entry', async () => {
    await writeFile(allowlist, ALLOWLIST)
    const herdr = fakeHerdr()
    await expect(herdrTaskRuntime(config, herdr.run, home).launch(launch(FLAGS())))
      .rejects.toThrow(/^pane-agent: .*\.claude\.json is missing or unreadable/)
    expect(herdr.opened()).toBe(false)
  })

  it('(control) leaves a pool that names no mode or allowlist unchecked', async () => {
    const herdr = fakeHerdr()
    const bare: HarnessLaunch = { name: 'plain-row', attempt: 1, harness: 'claude-code', command: 'claude', args: ['--model', 'sonnet'], env: {}, cwd }
    await herdrTaskRuntime(config, herdr.run, home).launch(bare)
    expect(herdr.started()).toBeDefined()
  })
})

describe('FM-PM-04: the daemon holds a row whose pane would load without its allowlist or login', () => {
  /**
   * The daemon's own boot and tick, its real Claude adapter and the real
   * launcher; only herdr is a stand-in. The `claude` pool names `dontAsk` and
   * an allowlist that is not there yet; the `plain` pool names neither, and its
   * row keeps the run open while the other waits.
   */
  const night = async () => {
    config.pools = {
      claude: { concurrency: 1, agent: { permissionMode: 'dontAsk', settings: allowlist } },
      plain: { concurrency: 1 },
    }
    Object.assign(config.lanes.find((lane) => lane.name === 'night')!, { concurrency: 2 })
    await writeConfig(config)
    const row = (name: string, pool: string) => ({
      name, brief: 'Do the row.', cwd, lock: null, plan_minutes: 30, budget_minutes: 60, cost_budget: 1,
      agent: { model: 'sonnet', pool },
    })
    await writeFile(join(instance, 'queue', 'night', 'tasks.json'), JSON.stringify([
      row('unattended-row', 'claude'), row('plain-row', 'plain'),
    ]))
    const herdr = fakeHerdr()
    const launcher = herdrTaskRuntime(config, herdr.run, home).launch
    const launches: HarnessLaunch[] = []
    const state = join(scratch, 'state')
    const session: DaemonSession = await boot(['--config', instance, '--lane', 'night', '--run', 'night-pm-04'], { HOME: home, XDG_STATE_HOME: state }, {
      locks: machineLocks({ instance: 'nova', root: join(state, 'positronic', 'machine', 'locks') }),
      launchHarness: async (launch) => { launches.push(launch); return launcher(launch) },
      sendPrompt: async () => undefined,
      hasTaskPane: async () => true,
      observePane: async () => ({ kind: 'open', screen: 'working on the task' }),
      probeHarness: async () => { throw new Error('no Herdr in this guard') },
      measureDisk: async () => 1n << 50n,
    })
    const tick = async () => {
      await session.readInputs()
      await session.observeTasks()
      await session.dispatch(await session.nextDecision())
    }
    return { session, herdr, launches, tick }
  }
  const startsOf = (herdr: ReturnType<typeof fakeHerdr>) =>
    herdr.calls.filter((args) => args.includes('agent') && args.includes('start'))
  const named = (herdr: ReturnType<typeof fakeHerdr>, name: string) =>
    startsOf(herdr).find((args) => args[args.indexOf('start') + 1] === name)

  it('holds the row with the reason and opens no pane for it, then starts it with both flags once the files are there', async () => {
    const { session, herdr, launches, tick } = await night()
    try {
      await tick()
      await tick()
      const events = await session.log.events()
      expect(events.filter((event) => event.kind === 'task.held')).toEqual([expect.objectContaining({
        task: 'unattended-row', why: expect.stringMatching(/^pane-agent: the allowlist .* is missing or unreadable$/),
      })])
      expect(named(herdr, 'unattended-row')).toBeUndefined()
      // (control) The pool that names no mode or allowlist starts unchecked, with no such flags.
      expect(named(herdr, 'plain-row')).toBeDefined()
      expect(named(herdr, 'plain-row')).not.toContain('--permission-mode')

      await writeFile(allowlist, ALLOWLIST)
      await writeFile(login(), '{}\n')
      await tick()
      const after = await session.log.events()
      expect(after).toContainEqual(expect.objectContaining({ kind: 'task.unheld', task: 'unattended-row' }))
      expect(after).toContainEqual(expect.objectContaining({ kind: 'task.started', task: 'unattended-row' }))
      const start = named(herdr, 'unattended-row')!
      const rest = start.slice(start.indexOf('--') + 1)
      expect(rest.slice(rest.indexOf('--permission-mode'))).toEqual(['--permission-mode', 'dontAsk', '--settings', allowlist])
      expect(await trusted(cwd)).toBe(true)
      // The launch carries what the pool names, so the launcher checks the pane against it.
      expect(launches.find((launch) => launch.name === 'unattended-row')?.poolAgent)
        .toEqual({ permissionMode: 'dontAsk', settings: allowlist })
      expect(launches.find((launch) => launch.name === 'plain-row')?.poolAgent).toBeUndefined()
    } finally {
      await session.close()
    }
  }, 60_000)
})
