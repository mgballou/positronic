import { mkdir, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { EMPTY_RUN_STATE, absPath, costPerPoint, dollars, mins, percent, taskId, zone } from '@positronic/deciding'
import type { EventDraft, RunState, Task } from '@positronic/deciding'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { checkHosts, hostedAgents } from '../../../apps/cli/src/hosts.js'
import type { InstallConfig } from '../../../apps/cli/src/install-config.js'
import { HOST_HOLD, RECHECK_MS, hostChecks, hostStore, placementHolds, statusText } from '../src/index.js'
import { loopback, start } from './loopback.js'
import type { Loopback } from './loopback.js'

let world: Loopback
beforeEach(async () => { world = await loopback() })
afterEach(async () => { await world.cleanup() })

const signIn = async () => {
  const base = join(world.remoteHome, '.config/positronic/hosts/second')
  await mkdir(join(base, 'claude'), { recursive: true })
  await mkdir(join(base, 'codex'), { recursive: true })
  await mkdir(join(world.remoteHome, 'work'), { recursive: true })
  await writeFile(join(base, 'claude/.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'secret-account-id' } }))
  await writeFile(join(base, 'codex/auth.json'), '{"token":"secret-token"}')
}
const failed = (harnesses = ['claude', 'codex']) =>
  hostChecks(world.ssh, world.hosts[1]!, 'sample', harnesses).filter((check) => !check.ok)

describe('doctor', () => {
  it('passes a host that is set up, and prints nothing from its config folders', async () => {
    await signIn()
    const checks = hostChecks(world.ssh, world.hosts[1]!, 'sample', ['claude', 'codex'])
    expect(checks.filter((check) => !check.ok)).toEqual([])
    expect(checks.map((check) => check.name)).toContain('host second claude sign-in')
    expect(JSON.stringify(checks)).not.toMatch(/secret/)
  })

  it.each([['claudeConfigDir', '.claude'], ['codexHome', '.codex']] as const)(
    'refuses a config directory symlink for %s before checking sign-in', async (key, directory) => {
      const alias = join(world.remoteHome, 'agent-config')
      await mkdir(join(world.remoteHome, directory))
      await symlink(join(world.remoteHome, directory), alias)
      const host = { ...world.hosts[1]!, [key]: alias }
      const scripts: string[] = []
      const checks = hostChecks((entry, script) => {
        scripts.push(script)
        return world.ssh(entry, script)
      }, host, 'sample', ['claude', 'codex'])
      expect(checks).toContainEqual(expect.objectContaining({ name: 'host second config folders', ok: false, why: expect.stringContaining('default') }))
      expect(scripts.join('\n')).not.toMatch(/accountUuid|auth\.json/)
    },
  )

  it('names the one step for each thing that is missing', async () => {
    const missing = failed()
    expect(missing.map((check) => check.name)).toEqual([
      'host second work root', 'host second config folders', 'host second claude sign-in', 'host second codex sign-in',
    ])
    expect(missing[2]!.fix).toBe('on the host, run: CLAUDE_CONFIG_DIR=~/.config/positronic/hosts/second/claude claude, then sign in')
  })

  it('stops at an unreachable host with the sign-in step', async () => {
    await world.down(true)
    const missing = failed()
    expect(missing).toHaveLength(1)
    expect(missing[0]).toMatchObject({ name: 'host second reachable' })
    expect(missing[0]!.fix).toContain('authorized_keys')
  })

  it('reports through doctor\'s own check, and checks nothing with no hosts', async () => {
    await world.down(true)
    const lines: string[] = []
    const check = async (name: string, _fix: string, fn: () => Promise<void>) => {
      await fn().then(() => lines.push(`green ${name}`), () => lines.push(`red ${name}`))
    }
    const config = { name: 'sample', session: 'sample', tasks: { harnesses: ['claude'] } } as unknown as InstallConfig
    await checkHosts(config, world.env, check, world.ssh)
    expect(lines).toEqual([])
    await checkHosts({ ...config, hosts: world.hosts } as InstallConfig, world.env, check, world.ssh)
    expect(lines).toEqual(['red host second reachable'])
  })
})

describe('status', () => {
  it('shows each host\'s last reading and refusal, and each agent\'s host', async () => {
    await start(world, 'row-one')
    const store = hostStore(world.state)
    const text = statusText(world.hosts, await store.status(), await store.all())
    expect(text).toContain('host here (local, linux): 4000 MiB free at 2026-01-05T10:00:00.000Z')
    expect(text).toContain('host second (ssh, macos): 8192 MiB free')
    expect(text).toContain('agent row-one on second')
  })

  it('shows a refusal', async () => {
    await world.down(true)
    await world.fleet.wouldPlace(world.row('row-one', { pin: 'second' }))
    const store = hostStore(world.state)
    expect(statusText(world.hosts, await store.status(), await store.all())).toContain('unreachable at 2026-01-05T10:00:00.000Z; refused: unreachable')
  })

  it('adds nothing with no hosts', () => {
    expect(statusText([], {}, [])).toBe('')
  })
})

describe('with no hosts configured', () => {
  it('hands the daemon this machine\'s runtime unchanged, with no gate', () => {
    const agents = hostedAgents({
      config: { name: 'sample', session: 'sample' } as InstallConfig, local: world.local.runtime,
      stateDirectory: world.state, env: world.env, prompt: async () => '', now: Date.now,
      shell: () => { throw new Error('no host may be asked') },
    })
    expect(agents.runtime).toBe(world.local.runtime)
    expect(agents.steps).toBeUndefined()
  })
})

const task = (host?: string): Task => ({
  id: taskId('row-one'), budget: dollars(1), minutes: mins(10), lock: null, brief: 'Add a line.',
  cwd: absPath(world.checkout), ...(host === undefined ? {} : { host }),
})
const state = (row: Task, over: Partial<RunState> = {}): RunState => ({
  ...EMPTY_RUN_STATE({ zone: zone('UTC'), rate: costPerPoint(1), ceiling: percent(1), deadline: null, concurrency: 1, idleSpan: mins(20), refill: false, recapWait: mins(10) }),
  queue: [row], ...over,
})

describe('a pinned row that does not fit', () => {
  it('is held once, then released when its host can take it', async () => {
    const events: EventDraft[] = []
    const append = async (event: EventDraft) => { events.push(event) }
    const holds = placementHolds(world.fleet, { folder: world.checkout, prompt: async () => 'Add a line.' }, () => world.clock.now)
    const row = task('second')
    await world.set('level', '4\n')
    expect(await holds.admit(row, state(row), append)).toBe(false)
    expect(events).toMatchObject([{ kind: 'task.held', why: `${HOST_HOLD}: pinned to second: memory pressure is critical` }])
    const held = state(row, { heldRows: [{ task: row.id, cwd: world.checkout, file: '', why: `${HOST_HOLD}: x` }] as never })
    expect(await holds.admit(row, held, append)).toBe(false)
    expect(events).toHaveLength(1)

    await world.set('level', '1\n')
    expect(await holds.lift(held, append)).toBe(false)
    world.clock.now += RECHECK_MS
    expect(await holds.lift(held, append)).toBe(true)
    expect(events.at(-1)).toMatchObject({ kind: 'task.unheld', task: 'row-one' })
  })
})
