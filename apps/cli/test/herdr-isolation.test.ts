import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { startChat } from '../src/chat.js'
import type { BootSession } from '../src/chat.js'
import type { Command } from '../src/command.js'
import { requestFirstWake } from '../src/first-wake.js'
import { questions, writeConfig } from '../src/install-config.js'
import type { InstallConfig } from '../src/install-config.js'
import { MIN_FREE_DISK_BYTES } from '../src/machine-guards.js'
import { wake } from '../src/schedule-command.js'
import { runnerReady } from '../src/scheduler.js'

/** The disk gate has its own tests; these give it a roomy disk, not the runner's real one (a runner under 1 GiB free failed them on 1 December). */
const roomyDisk = async () => MIN_FREE_DISK_BYTES * 2n

type Agent = { name: string; agent: string; cwd: string; interactive_ready: boolean; agent_status: string; prompts: string[] }
type Session = { up: boolean; bootable: boolean; panes: Map<string, string>; agents: Map<string, Agent> }
type Call = { owner: string; session: string | null; args: string[] }

/** herdr with one server per session; a call without `--session` is a call to its default session. */
class FakeHerdr {
  readonly sessions = new Map<string, Session>()
  readonly calls: Call[] = []
  readonly boots: { owner: string; session: string }[] = []

  session(name: string): Session {
    let session = this.sessions.get(name)
    if (!session) this.sessions.set(name, session = { up: false, bootable: true, panes: new Map(), agents: new Map() })
    return session
  }

  /** The command and boot one instance's code receives, so every call is filed under that owner. */
  as(owner: InstallConfig): { run: Command; boot: BootSession } {
    const run: Command = (program, args) => {
      if (program !== 'herdr') throw new Error(`unexpected program ${program}`)
      const session = args[0] === '--session' ? args[1] ?? null : null
      this.calls.push({ owner: owner.session, session, args })
      if (session === null) throw new Error('call reached the default session')
      return this.answer(this.session(session), session, args.slice(2))
    }
    const boot: BootSession = async session => {
      this.boots.push({ owner: owner.session, session })
      if (this.session(session).bootable) this.session(session).up = true
    }
    return { run, boot }
  }

  private answer(session: Session, name: string, args: string[]): string {
    if (!session.up) throw new Error(`no server for session ${name}`)
    const [noun, verb, target] = args
    const flag = (key: string): string => args[args.indexOf(key) + 1]!
    const agent = (): Agent => {
      const found = session.agents.get(target!)
      if (!found) throw new Error(`no agent ${target} in session ${name}`)
      return found
    }
    if (noun === 'workspace' && verb === 'list') return '{"result":{"workspaces":[]}}'
    if (noun === 'workspace' && verb === 'create') {
      const pane = `${name}:p${session.panes.size + 1}`
      session.panes.set(pane, flag('--cwd'))
      return JSON.stringify({ result: { root_pane: { pane_id: pane } } })
    }
    if (noun === 'agent' && verb === 'list') return JSON.stringify({ result: { agents: [...session.agents.values()] } })
    if (noun === 'agent' && verb === 'get') return JSON.stringify({ result: { agent: agent() } })
    if (noun === 'agent' && verb === 'prompt') { agent().prompts.push(args.at(-1)!); return '{}' }
    if (noun === 'agent' && verb === 'start') {
      const cwd = session.panes.get(flag('--pane'))
      if (cwd === undefined) throw new Error(`pane ${flag('--pane')} is not in session ${name}`)
      session.agents.set(target!, { name: target!, agent: flag('--kind'), cwd, interactive_ready: true, agent_status: 'idle', prompts: [] })
      return '{}'
    }
    throw new Error(`unexpected herdr call ${args.join(' ')}`)
  }

  /** The run pane a lane wakes, started in its instance's own session. */
  startRunner(config: InstallConfig): void {
    const name = `${config.name}-runner`
    this.session(config.session).agents.set(name, { name, agent: config.chat.harness, cwd: config.folder, interactive_ready: true, agent_status: 'idle', prompts: [] })
  }

  agentNames(session: string): string[] { return [...this.session(session).agents.keys()].sort() }
  prompts(session: string, agent: string): string[] { return this.session(session).agents.get(agent)?.prompts ?? [] }
  callsSince(mark: number): Call[] { return this.calls.slice(mark) }
}

let root = ''
let first: InstallConfig
let second: InstallConfig
const night = new Date(2026, 9, 21, 23, 30)

async function instance(name: string): Promise<InstallConfig> {
  const folder = join(root, name)
  await mkdir(folder, { recursive: true })
  const answers = [name, folder, 'claude', '', 'night@23:00-07:00']
  const config = await questions(async () => answers.shift()!, join(root, 'home'))
  await writeConfig(config)
  return config
}

function expectOwnSessions(herdr: FakeHerdr, calls: Call[]): void {
  expect(calls.filter(call => call.session === null)).toEqual([])
  expect(calls.filter(call => call.session !== call.owner)).toEqual([])
  expect(herdr.boots.filter(boot => boot.session !== boot.owner)).toEqual([])
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'positronic-herdr-isolation-'))
  first = await instance('first')
  second = await instance('second')
})
afterEach(() => rm(root, { recursive: true, force: true }))

test('two instances open panes and prompt helpers only in their own sessions', async () => {
  const herdr = new FakeHerdr()
  for (const config of [first, second]) {
    const { run, boot } = herdr.as(config)
    await startChat(config, run, boot)
    herdr.startRunner(config)
    expect(runnerReady(config, run)).toBe(true)
    expect(await wake(config.folder, 'night', run, night, roomyDisk)).toBe('Lane night delivered.\n')
    requestFirstWake(config, run)
    await startChat(config, run, boot)
  }

  expectOwnSessions(herdr, herdr.calls)
  expect(herdr.agentNames('first')).toEqual(['first', 'first-runner'])
  expect(herdr.agentNames('second')).toEqual(['second', 'second-runner'])
  expect([...herdr.session('first').panes]).toEqual([['first:p1', first.folder]])
  expect([...herdr.session('second').panes]).toEqual([['second:p1', second.folder]])
  for (const config of [first, second]) {
    expect(herdr.prompts(config.session, `${config.name}-runner`)).toEqual([expect.stringContaining('Run lane night')])
    expect(herdr.prompts(config.session, `${config.name}-runner`)[0]).toContain(config.folder)
    expect(herdr.prompts(config.session, config.name)).toEqual([expect.stringContaining('Read FIRST-WAKE.md')])
  }
})

test('an unavailable session refuses visibly, then recovers by retrying only that session', async () => {
  const herdr = new FakeHerdr()
  const one = herdr.as(first)
  await startChat(first, one.run, one.boot)
  herdr.startRunner(first)
  const before = { agents: herdr.agentNames('first'), panes: [...herdr.session('first').panes] }
  herdr.session('second').bootable = false

  const two = herdr.as(second)
  const refused = herdr.calls.length
  await expect(startChat(second, two.run, two.boot)).rejects.toThrow("Herdr session second did not answer; fix: herdr session attach 'second'")
  expect(runnerReady(second, two.run)).toBe(false)
  await expect(wake(second.folder, 'night', two.run, night, roomyDisk)).rejects.toThrow('Run pane has not answered')
  expect(herdr.callsSince(refused).length).toBeGreaterThan(20)
  expectOwnSessions(herdr, herdr.callsSince(refused))
  expect(herdr.agentNames('second')).toEqual([])
  expect({ agents: herdr.agentNames('first'), panes: [...herdr.session('first').panes] }).toEqual(before)
  expect(herdr.prompts('first', 'first-runner')).toEqual([])

  herdr.session('second').bootable = true
  const recovered = herdr.calls.length
  await startChat(second, two.run, two.boot)
  herdr.startRunner(second)
  expect(await wake(second.folder, 'night', two.run, night, roomyDisk)).toBe('Lane night delivered.\n')
  expectOwnSessions(herdr, herdr.callsSince(recovered))
  expect(herdr.agentNames('second')).toEqual(['second', 'second-runner'])
  expect(herdr.prompts('second', 'second-runner')).toHaveLength(1)
  expect({ agents: herdr.agentNames('first'), panes: [...herdr.session('first').panes] }).toEqual(before)
  expect(herdr.prompts('first', 'first-runner')).toEqual([])
})
