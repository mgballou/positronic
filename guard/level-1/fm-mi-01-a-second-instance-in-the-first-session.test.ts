/**
 * **FM-MI-01: a second instance on one machine opens its panes or its helper
 * in the first instance's herdr session.**
 *
 * 30 September: "i see '[the second instance] helper' as a panel here in this
 * herdr session." The rule: an instance opens panes in its own session.
 * The catalog's test: install two instances, start a task in each, expect each
 * pane in its own session. This guard routes chats, tasks and helpers through
 * their normal launchers against an isolated fake Herdr.
 */

import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { startChat } from '../../apps/cli/src/chat.js'
import type { Command } from '../../apps/cli/src/command.js'
import { questions } from '../../apps/cli/src/install-config.js'
import type { InstallConfig } from '../../apps/cli/src/install-config.js'
import { claimInstance, readInstanceList, registerInstance } from '../../apps/cli/src/instance-list.js'
import { herdrTaskRuntime } from '../../apps/cli/src/herdr-task.js'
import { sendRoutedPrompt } from '../../apps/daemon/src/helper-start.js'
import { claudeCodeAdapter } from '../../packages/deciding/src/adapters/claude-code.js'

type Agent = { name: string; agent: string; cwd: string; interactive_ready: boolean }

/** One herdr server for the machine: sessions by name, each with its own agents. */
const fakeHerdr = () => {
  const sessions = new Map<string, Agent[]>()
  const calls: { session: string | undefined; args: string[] }[] = []
  let pane = 0
  const run: Command = (program, args) => {
    expect(program).toBe('herdr')
    const session = args[0] === '--session' ? args[1] : undefined
    calls.push({ session, args })
    const rest = session === undefined ? args : args.slice(2)
    const key = session ?? 'default'
    if (!sessions.has(key)) throw new Error(`no session ${key}`)
    const agents = sessions.get(key)!
    if (rest[0] === 'workspace' && rest[1] === 'list') return '{"result":{"workspaces":[]}}'
    if (rest[0] === 'agent' && rest[1] === 'list') return JSON.stringify({ result: { agents } })
    if (rest[0] === 'agent' && rest[1] === 'get') return JSON.stringify({ result: { agent: { agent_status: 'working' } } })
    if (rest[0] === 'agent' && rest[1] === 'prompt') return '{}'
    if (rest[0] === 'workspace' && rest[1] === 'create') {
      pane += 1
      return JSON.stringify({ result: { root_pane: { pane_id: `w${pane}:p1` } } })
    }
    if (rest[0] === 'agent' && rest[1] === 'start') {
      const cwd = calls.findLast((c) => c.args.includes('create'))?.args
      const folder = cwd?.[cwd.indexOf('--cwd') + 1] ?? ''
      agents.push({ name: rest[2]!, agent: rest[4]!, cwd: folder, interactive_ready: true })
      return '{}'
    }
    throw new Error(`unexpected herdr ${args.join(' ')}`)
  }
  const boot = async (session: string) => {
    sessions.set(session, [])
  }
  return { sessions, calls, run, boot }
}

let root = ''
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'positronic-fm-mi-01-'))
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const install = async (name: string): Promise<InstallConfig> => {
  const folder = join(root, name)
  await mkdir(folder, { recursive: true })
  const answers = [name, folder, 'claude', '', '']
  return questions(async () => answers.shift()!, root)
}

describe('FM-MI-01: two instances on one machine keep to their own sessions', () => {
  it('derives each instance its own session from its name', async () => {
    const [nova, astra] = [await install('nova'), await install('astra')]
    expect([nova.session, astra.session]).toEqual(['nova', 'astra'])
  })

  it('names its own session on every herdr call, and starts its chat there', async () => {
    const herdr = fakeHerdr()
    const nova = await install('nova')
    const astra = await install('astra')
    await startChat(nova, herdr.run, herdr.boot)
    const novaCalls = herdr.calls.length
    await startChat(astra, herdr.run, herdr.boot)

    expect(herdr.calls.slice(0, novaCalls).map((c) => c.session)).toEqual(
      Array(novaCalls).fill('nova'),
    )
    expect(herdr.calls.slice(novaCalls).map((c) => c.session)).toEqual(
      Array(herdr.calls.length - novaCalls).fill('astra'),
    )
    expect(herdr.sessions.get('nova')?.map((a) => a.name)).toEqual(['nova'])
    expect(herdr.sessions.get('astra')?.map((a) => a.name)).toEqual(['astra'])
  })

  it('opens each task only in its own instance session', async () => {
    const herdr = fakeHerdr()
    const [first, second] = [await install('nova'), await install('astra')]
    for (const config of [first, second]) {
      await herdr.boot(config.session)
      const { launch } = herdrTaskRuntime(config, herdr.run, root)
      const adapter = claudeCodeAdapter({ launch })
      await adapter.start({ name: `task-${config.name}`, cwd: config.folder, model: 'haiku', args: [] })
    }
    for (const config of [first, second]) {
      expect(herdr.sessions.get(config.session)).toEqual([
        expect.objectContaining({ name: `task-${config.name}`, cwd: config.folder }),
      ])
    }
  })

  it('refuses to adopt a chat of the same name that another folder started', async () => {
    const herdr = fakeHerdr()
    const first = await install('nova')
    await startChat(first, herdr.run, herdr.boot)

    const elsewhere = join(root, 'second-nova')
    await mkdir(elsewhere, { recursive: true })
    const second = { ...first, folder: elsewhere }
    await expect(startChat(second, herdr.run, herdr.boot)).rejects.toThrow(
      'Existing chat has a different harness or folder',
    )
  })

  it('starts helpers only in the instance session, for two instances against a fake Herdr', async () => {
    const herdr = fakeHerdr()
    const nova = await install('nova')
    const astra = await install('astra')
    await herdr.boot(nova.session)
    await herdr.boot(astra.session)

    await sendRoutedPrompt({ config: nova, run: herdr.run, prompt: 'recover-unknown-state', body: 'Help nova', task: null })
    const novaCalls = herdr.calls.length
    await sendRoutedPrompt({ config: astra, run: herdr.run, prompt: 'recover-unknown-state', body: 'Help astra', task: null })

    expect(herdr.calls.slice(0, novaCalls).map((call) => call.session)).toEqual(
      Array(novaCalls).fill(nova.session),
    )
    expect(herdr.calls.slice(novaCalls).map((call) => call.session)).toEqual(
      Array(herdr.calls.length - novaCalls).fill(astra.session),
    )
    for (const [config, calls] of [[nova, herdr.calls.slice(0, novaCalls)], [astra, herdr.calls.slice(novaCalls)]] as const) {
      expect(calls.some((call) => call.args.includes('agent') && call.args.includes('start'))).toBe(true)
      expect(calls.some((call) => call.args.includes('agent') && call.args.includes('prompt'))).toBe(true)
      expect(calls.filter((call) => call.args.includes('--label')).every((call) => call.session === config.session)).toBe(true)
    }
  })

  it('refuses a second instance configured onto a session another instance owns', async () => {
    const env = {
      XDG_CONFIG_HOME: join(root, 'config'),
      XDG_STATE_HOME: join(root, 'state'),
    }
    const nova = await install('nova')
    const astra = await install('astra')
    await registerInstance(nova, root, env)

    // Astra's config names nova's session, so its panes would open in nova's.
    const onNovaSession = { ...astra, session: nova.session }
    await expect(claimInstance(onNovaSession, root, env)).rejects.toThrow(
      `Herdr session ${nova.session} is already registered to nova`,
    )
    await expect(registerInstance(onNovaSession, root, env)).rejects.toThrow(
      `Herdr session ${nova.session} is already registered to nova`,
    )
    expect((await readInstanceList(root, env)).instances.map((i) => i.name)).toEqual(['nova'])

    // (control) the same instance on its own session is accepted.
    await registerInstance(astra, root, env)
    expect((await readInstanceList(root, env)).instances.map((i) => i.name)).toEqual(['astra', 'nova'])
  })
})
