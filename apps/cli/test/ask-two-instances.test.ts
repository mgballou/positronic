import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { access, chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { join, resolve } from 'node:path'
import { expect, test } from 'vitest'
import { repository } from '@positronic/runtime'
import { init } from '../src/install.js'
import { readInstanceList } from '../src/instance-list.js'
import { askHerdr } from './ask-herdr.js'
import { installFixture } from './install-fixture.js'

const execFileAsync = promisify(execFile)

const cliFixture = async () => {
  const fixture = await installFixture()
  const first = join(fixture.root, 'first instance')
  const second = join(fixture.root, 'second instance')
  const herdrBin = join(fixture.root, 'bin')
  const herdrLog = join(fixture.root, 'herdr-args')
  const env = {
    ...process.env,
    HOME: fixture.home,
    XDG_CONFIG_HOME: join(fixture.home, '.config'),
    XDG_STATE_HOME: join(fixture.home, '.local/state'),
    HERDR_LOG: herdrLog,
    PATH: `${herdrBin}:${process.env.PATH ?? ''}`,
  }
  const folders = new Map<string, string>()
  const run = (program: string, args: string[], cwd?: string, commandEnv?: Readonly<Record<string, string | undefined>>): string => {
    if (program === 'herdr' && args.includes('agent') && args.includes('list')) return JSON.stringify({ result: { agents: [] } })
    if (program === 'herdr' && args.includes('agent') && args.includes('get')) {
      const name = args.at(-1)!
      return JSON.stringify({ result: { agent: { name, agent: 'codex', cwd: folders.get(name) ?? cwd, interactive_ready: true, agent_status: 'idle' } } })
    }
    return fixture.run(program, args, cwd, commandEnv)
  }
  const install = async (name: string, folder: string) => {
    folders.set(name, folder)
    const answers = [name, folder, 'codex', '', '']
    const result = await init([], async () => answers.shift()!, fixture.home, run, fixture.pkg, '24.0.0', env)
    expect(result.code).toBe(0)
  }
  const acceptAsks = async () => {
    const listPath = join(env.XDG_STATE_HOME, 'positronic/machine/instances.json')
    const list = await readInstanceList(fixture.home, env)
    await repository('instanceList').write(listPath, {
      ...list,
      instances: list.instances.map(instance => instance.name === 'orbit' ? { ...instance, asks: { from: ['nova'] } } : instance),
    })
  }
  const cli = async (args: string[]) => {
    const root = resolve(import.meta.dirname, '../../..')
    const tsx = join(root, 'node_modules/tsx/dist/cli.mjs')
    const entry = join(root, 'apps/cli/src/bin.ts')
    return execFileAsync(process.execPath, [tsx, entry, ...args], { cwd: root, env, timeout: 30000 })
  }
  const expectUnreadable = async (folder: string) => {
    await expect(access(folder, constants.R_OK)).rejects.toMatchObject({ code: 'EACCES' })
  }
  const prepare = async () => {
    await mkdir(herdrBin)
    await writeFile(join(herdrBin, 'herdr'), askHerdr)
    await chmod(join(herdrBin, 'herdr'), 0o700)
    await writeFile(herdrLog, '')
    await install('nova', first)
    await install('orbit', second)
    await acceptAsks()
  }

  return { fixture, first, second, herdrLog, env, install, acceptAsks, cli, expectUnreadable, prepare }
}

// Root reads and writes past file modes, so nothing would be refused.
test.skipIf(process.getuid?.() === 0)('the CLI asks and replies while each peer repo is unreadable', async () => {
  const { fixture, first, second, herdrLog, env, cli, expectUnreadable, prepare } = await cliFixture()
  let id: string
  try {
    await prepare()

    await chmod(second, 0o000)
    try {
      await expectUnreadable(second)
      const result = await cli(['ask', '--folder', first, '--to', 'orbit', '--message', 'Which build passed?'])
      id = result.stdout.trim()
      expect(id).toMatch(/^[A-Za-z0-9_-]+$/)
    } finally {
      await chmod(second, 0o700)
    }

    await chmod(first, 0o000)
    try {
      await expectUnreadable(first)
      const result = await cli(['reply', '--folder', second, '--id', id!, '--message', 'The runtime check passed.'])
      expect(result.stdout.trim()).toBe(id)
    } finally {
      await chmod(first, 0o700)
    }

    const calls = (await readFile(herdrLog)).toString().split('\0').filter(Boolean)
    expect(calls).toEqual([
      '--session', 'orbit', 'agent', 'prompt', 'orbit',
      `ASK orbit [from nova nova; read only client scope nova and shared records; use positronic recall --ask-id ${id!}]: Which build passed? (ask ${id!}; answer with positronic reply --id ${id!})`,
      '--session', 'nova', 'agent', 'prompt', 'nova',
      `ANSWER nova [from orbit orbit]: The runtime check passed. (ask ${id!})`,
    ])

    await expect(repository('ask').read(join(env.XDG_STATE_HOME, 'positronic/orbit/inbox', `${id!}.json`)))
      .resolves.toMatchObject({ prompt: 'Which build passed?', status: 'answered', answer: 'The runtime check passed.' })
    await expect(repository('ask').read(join(env.XDG_STATE_HOME, 'positronic/nova/work/asks', `${id!}.json`)))
      .resolves.toMatchObject({ prompt: 'Which build passed?', status: 'open' })
    await expect(repository('ask').read(join(env.XDG_STATE_HOME, 'positronic/nova/inbox', `${id!}-answer.json`)))
      .resolves.toMatchObject({ answer: 'The runtime check passed.', status: 'answered' })
  } finally {
    await chmod(first, 0o700).catch(() => undefined)
    await chmod(second, 0o700).catch(() => undefined)
    await fixture.close()
  }
}, 30000)
