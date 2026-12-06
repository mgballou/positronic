import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import type { Command } from '../src/command.js'
import { doctor } from '../src/doctor.js'
import { init } from '../src/install.js'
import { checkInstanceList, readInstanceList, registerInstance } from '../src/instance-list.js'
import { readConfig, writeConfig } from '../src/install-config.js'
import { upgrade } from '../src/upgrade.js'
import { installFixture } from './install-fixture.js'

test('two installs in one scratch home each find the other through the machine instance list', async () => {
  const fixture = await installFixture()
  try {
    const env = { XDG_CONFIG_HOME: join(fixture.home, '.config'), XDG_STATE_HOME: join(fixture.home, '.local/state') }
    const configs = new Map<string, string>()
    const run: Command = (program, args, cwd, commandEnv) => {
      if (program === 'herdr' && args.includes('agent') && args.includes('list')) return JSON.stringify({ result: { agents: [] } })
      if (program === 'herdr' && args.includes('agent') && args.includes('get')) {
        const name = args.at(-1)!
        return JSON.stringify({ result: { agent: { name, agent: 'codex', cwd: configs.get(name) ?? cwd, interactive_ready: true, agent_status: 'idle' } } })
      }
      return fixture.run(program, args, cwd, commandEnv)
    }
    const install = async (name: string, folderName: string) => {
      const folder = join(fixture.root, folderName)
      configs.set(name, folder)
      const answers = [name, folder, 'codex', '', '']
      const result = await init([], async () => answers.shift()!, fixture.home, run, fixture.pkg, '24.0.0', env)
      expect(result.code).toBe(0)
      return folder
    }

    const firstFolder = await install('nova', 'first instance')
    const secondFolder = await install('orbit', 'second instance')
    const fromFirst = await readInstanceList(fixture.home, env)
    const fromSecond = JSON.parse(await readFile(join(env.XDG_STATE_HOME, 'positronic/machine/instances.json'), 'utf8')) as { instances: { name: string; folder: string }[] }

    expect(fromFirst.instances.map(instance => instance.name)).toEqual(['nova', 'orbit'])
    expect(fromSecond.instances.find(instance => instance.name === 'nova')?.folder).toBe(firstFolder)
    expect(fromFirst.instances.find(instance => instance.name === 'orbit')?.folder).toBe(secondFolder)
    expect(fromFirst.instances.find(instance => instance.name === 'nova')?.asks).toEqual({ from: [] })

    await rm(firstFolder, { recursive: true })
    const health = await doctor(secondFolder, fixture.home, run, fixture.pkg, env)
    expect(health.code).toBe(1)
    expect(health.stdout).toContain('dead instance nova: folder is missing')
  } finally { await fixture.close() }
})

test('upgrade refreshes the registered session and socket', async () => {
  const fixture = await installFixture()
  try {
    const env = { XDG_CONFIG_HOME: join(fixture.home, '.config'), XDG_STATE_HOME: join(fixture.home, '.local/state') }
    const answers = ['nova', fixture.folder, 'codex', '', '']
    const installed = await init([], async () => answers.shift()!, fixture.home, fixture.run, fixture.pkg, '24.0.0', env)
    expect(installed.code).toBe(0)
    const config = await readConfig(fixture.folder)
    config.session = 'nova-chat'
    await writeConfig(config)

    expect((await upgrade(fixture.folder, fixture.home, env, true, fixture.pkg, fixture.run)).code).toBe(0)
    const entry = (await readInstanceList(fixture.home, env)).instances[0]
    expect(entry).toMatchObject({ session: 'nova-chat', socket: join(fixture.home, '.config/herdr/sessions/nova-chat/herdr.sock') })

    // herdr's own session, which an adopted instance's panes live in (road map, 4 December, S3), keeps its socket at the top.
    config.session = 'default'
    await writeConfig(config)
    expect((await upgrade(fixture.folder, fixture.home, env, true, fixture.pkg, fixture.run)).code).toBe(0)
    expect((await readInstanceList(fixture.home, env)).instances[0]).toMatchObject({ session: 'default', socket: join(fixture.home, '.config/herdr/herdr.sock') })
  } finally { await fixture.close() }
})

test('refusing a duplicate name keeps the original entry, permissions, and roots', async () => {
  const fixture = await installFixture()
  try {
    const env = { XDG_CONFIG_HOME: join(fixture.home, '.config'), XDG_STATE_HOME: join(fixture.home, '.local/state') }
    const answers = ['nova', fixture.folder, 'codex', '', '']
    expect((await init([], async () => answers.shift()!, fixture.home, fixture.run, fixture.pkg, '24.0.0', env)).code).toBe(0)
    const config = await readConfig(fixture.folder)
    config.scope = { repos: [fixture.folder, join(fixture.root, 'trusted repo')], recall: join(fixture.root, 'private recall'), vault: join(fixture.root, 'private vault') }
    config.roots.codex = join(fixture.root, 'private codex root')
    await writeConfig(config)

    const listPath = join(env.XDG_STATE_HOME, 'positronic/machine/instances.json')
    const before = await readInstanceList(fixture.home, env)
    before.instances[0]!.asks.from = ['orbit']
    await writeFile(listPath, `${JSON.stringify(before, null, 2)}\n`)

    const duplicateAnswers = ['nova', join(fixture.root, 'second instance'), 'codex', '', '']
    const result = await init([], async () => duplicateAnswers.shift()!, fixture.home, fixture.run, fixture.pkg, '24.0.0', env)

    expect(result.code).toBe(1)
    expect(result.stderr).toContain('Name nova is already registered')
    expect(await readInstanceList(fixture.home, env)).toEqual(before)
    await expect(readConfig(fixture.folder)).resolves.toMatchObject({ scope: config.scope, roots: config.roots })
  } finally { await fixture.close() }
})

test('refusing a herdr session already registered to another name keeps the original entry', async () => {
  const fixture = await installFixture()
  try {
    const env = { XDG_CONFIG_HOME: join(fixture.home, '.config'), XDG_STATE_HOME: join(fixture.home, '.local/state') }
    const answers = ['nova', fixture.folder, 'codex', '', '']
    expect((await init([], async () => answers.shift()!, fixture.home, fixture.run, fixture.pkg, '24.0.0', env)).code).toBe(0)
    const config = await readConfig(fixture.folder)
    const before = await readInstanceList(fixture.home, env)

    const sessionConflict = await registerInstance({ ...config, name: 'orbit', folder: join(fixture.root, 'second instance') }, fixture.home, env)
      .then(() => false, () => true)
    const sessionListUnchanged = JSON.stringify(await readInstanceList(fixture.home, env)) === JSON.stringify(before)

    const current = await readInstanceList(fixture.home, env)
    current.instances[0]!.socket = join(env.XDG_CONFIG_HOME, 'herdr/sessions/orbit-chat/herdr.sock')
    await writeFile(join(env.XDG_STATE_HOME, 'positronic/machine/instances.json'), `${JSON.stringify(current, null, 2)}\n`)
    const socketConflict = await registerInstance({ ...config, name: 'orbit', folder: join(fixture.root, 'second instance'), session: 'orbit-chat' }, fixture.home, env)
      .then(() => false, () => true)

    expect({ sessionConflict, sessionListUnchanged, socketConflict }).toEqual({ sessionConflict: true, sessionListUnchanged: true, socketConflict: true })
    expect(await readInstanceList(fixture.home, env)).toEqual(current)
  } finally { await fixture.close() }
})

test('a peer with a live folder but dead herdr session fails the instance list check', async () => {
  const fixture = await installFixture()
  try {
    const env = { XDG_CONFIG_HOME: join(fixture.home, '.config'), XDG_STATE_HOME: join(fixture.home, '.local/state') }
    const answers = ['nova', fixture.folder, 'codex', '', '']
    expect((await init([], async () => answers.shift()!, fixture.home, fixture.run, fixture.pkg, '24.0.0', env)).code).toBe(0)
    const config = await readConfig(fixture.folder)
    const peerFolder = join(fixture.root, 'peer instance')
    const peer = { ...config, name: 'orbit', folder: peerFolder, session: 'orbit-chat' }
    await mkdir(peerFolder)
    await registerInstance(peer, fixture.home, env)

    await expect(checkInstanceList(config, fixture.home, env, () => { throw new Error('peer session unavailable') }))
      .rejects.toThrow('dead instance orbit: herdr session orbit-chat does not answer')
  } finally { await fixture.close() }
})

test('refreshing the same name and folder keeps its ask permissions and scoped roots', async () => {
  const fixture = await installFixture()
  try {
    const env = { XDG_CONFIG_HOME: join(fixture.home, '.config'), XDG_STATE_HOME: join(fixture.home, '.local/state') }
    const answers = ['nova', fixture.folder, 'codex', '', '']
    expect((await init([], async () => answers.shift()!, fixture.home, fixture.run, fixture.pkg, '24.0.0', env)).code).toBe(0)
    const config = await readConfig(fixture.folder)
    config.scope = { repos: [fixture.folder, join(fixture.root, 'trusted repo')], recall: join(fixture.root, 'private recall'), vault: join(fixture.root, 'private vault') }
    config.roots.codex = join(fixture.root, 'private codex root')
    await writeConfig(config)
    const listPath = join(env.XDG_STATE_HOME, 'positronic/machine/instances.json')
    const before = await readInstanceList(fixture.home, env)
    before.instances[0]!.asks.from = ['orbit', 'sol']
    await writeFile(listPath, `${JSON.stringify(before, null, 2)}\n`)

    const refreshAnswers = ['nova', fixture.folder, 'codex', '', '']
    expect((await init(['--force'], async () => refreshAnswers.shift()!, fixture.home, fixture.run, fixture.pkg, '24.0.0', env)).code).toBe(0)

    expect((await readInstanceList(fixture.home, env)).instances[0]?.asks.from).toEqual(['orbit', 'sol'])
    await expect(readConfig(fixture.folder)).resolves.toMatchObject({ scope: config.scope, roots: config.roots })
  } finally { await fixture.close() }
})

test('registering an existing name for another folder changes nothing', async () => {
  const fixture = await installFixture()
  try {
    const env = { XDG_CONFIG_HOME: join(fixture.home, '.config'), XDG_STATE_HOME: join(fixture.home, '.local/state') }
    const installed = await init([], fixture.ask(), fixture.home, fixture.run, fixture.pkg, '24.0.0', env)
    expect(installed.code).toBe(0)
    const listFile = join(env.XDG_STATE_HOME, 'positronic/machine/instances.json')
    const list = await readInstanceList(fixture.home, env)
    await writeFile(listFile, `${JSON.stringify({ instances: list.instances.map(entry => ({ ...entry, asks: { from: ['orbit'] } })) })}\n`)
    const before = await readFile(listFile, 'utf8')
    const elsewhere = join(fixture.root, 'another folder')
    await mkdir(elsewhere)

    await expect(registerInstance({ ...await readConfig(fixture.folder), folder: elsewhere }, fixture.home, env))
      .rejects.toThrow(/nova is already registered for/)
    expect(await readFile(listFile, 'utf8')).toBe(before)
  } finally { await fixture.close() }
})
