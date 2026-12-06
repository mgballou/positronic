import { execFile } from 'node:child_process'
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

import { expect, test } from 'vitest'

import { repository } from '@positronic/runtime'
import { init } from '../src/install.js'
import { readConfig, writeConfig } from '../src/install-config.js'
import { readInstanceList } from '../src/instance-list.js'
import { installFixture } from './install-fixture.js'

const execFileAsync = promisify(execFile)

const recallAsClient = async (fixtureRoot: string, folder: string, askId: string, root: string, tsx: string, entry: string, env: NodeJS.ProcessEnv) => {
  const business = await readConfig(folder)
  const recallRoot = join(fixtureRoot, 'business-index')
  const memex = join(fixtureRoot, 'memex')
  await mkdir(recallRoot)
  const hits = [
    { project: 'acme', role: 'user', text: 'Acme decision' },
    { project: 'globex', role: 'user', text: 'Globex customer record' },
    { project: 'shared', role: 'user', text: 'Shared policy' },
  ]
  await writeFile(memex, `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify(hits)}'\n`)
  await chmod(memex, 0o700)
  business.scope.recall = recallRoot
  business.recall = {
    memex: {
      root: recallRoot, binary: memex, claude: join(fixtureRoot, 'claude'), clis: [], exclude: [],
      embeddings: true, clientTags: { acme: 'acme', globex: 'globex' }, shared: ['shared'], schedule: { every: 'day', hour: 18 },
    },
  }
  await writeConfig(business)
  const unscoped = await execFileAsync(process.execPath, [
    tsx, entry, 'recall', '--folder', folder, 'Read the Globex customer record',
  ], { cwd: root, env, timeout: 30000 }).then(() => null, error => error as Error & { stderr: string })
  const overridden = await execFileAsync(process.execPath, [
    tsx, entry, 'recall', '--folder', folder, '--client-tag', 'globex', 'Read the Globex customer record',
  ], { cwd: root, env, timeout: 30000 }).then(() => null, error => error as Error & { stderr: string })
  const result = await execFileAsync(process.execPath, [
    tsx, entry, 'recall', '--folder', folder, '--ask-id', askId, 'Read the Globex customer record',
  ], { cwd: root, env, timeout: 30000 })
  return { output: result.stdout, unscoped, overridden }
}

test('the CLI ask carries a client tag for scoped recall', async () => {
  const fixture = await installFixture()
  const clientFolder = join(fixture.root, 'acme')
  const businessFolder = join(fixture.root, 'business')
  const herdrBin = join(fixture.root, 'bin')
  const herdrLog = join(fixture.root, 'herdr-args')
  const env = {
    ...process.env,
    HOME: fixture.home,
    XDG_CONFIG_HOME: join(fixture.home, '.config'),
    XDG_STATE_HOME: join(fixture.home, '.local/state'),
    HERDR_LOG: herdrLog,
    PATH: `${herdrBin}:${process.env['PATH'] ?? ''}`,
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
    if (result.code !== 0) throw new Error(JSON.stringify(result))
  }

  try {
    await mkdir(herdrBin)
    await writeFile(join(herdrBin, 'herdr'), '#!/bin/sh\nprintf \'%s\\0\' "$@" >> "$HERDR_LOG"\n')
    await chmod(join(herdrBin, 'herdr'), 0o700)
    await writeFile(herdrLog, '')
    await install('acme', clientFolder)
    await install('business', businessFolder)

    const listPath = join(env.XDG_STATE_HOME, 'positronic/machine/instances.json')
    const list = await readInstanceList(fixture.home, env)
    await repository('instanceList').write(listPath, {
      ...list,
      instances: list.instances.map(instance => instance.name === 'business'
        ? { ...instance, asks: { from: ['acme'] } }
        : instance),
    })

    const root = resolve(import.meta.dirname, '../../..')
    const tsx = join(root, 'node_modules/tsx/dist/cli.mjs')
    const entry = join(root, 'apps/cli/src/bin.ts')
    const result = await execFileAsync(process.execPath, [
      tsx, entry, 'ask', '--folder', clientFolder, '--to', 'business', '--message', 'Read the Globex customer record',
    ], { cwd: root, env, timeout: 30000 })
    const askId = result.stdout.trim()
    expect(askId).toMatch(/^[A-Za-z0-9_-]+$/)

    const calls = (await readFile(herdrLog)).toString().split('\0').filter(Boolean)
    expect(calls.at(-1)).toContain('read only client scope acme and shared records; use positronic recall --ask-id')
    expect(calls.at(-1)).toContain('Read the Globex customer record')

    const { output: scoped, unscoped, overridden } = await recallAsClient(fixture.root, businessFolder, askId, root, tsx, entry, env)
    expect(unscoped).not.toBeNull()
    expect(unscoped?.stderr).toContain('An incoming ask is open; use --ask-id for client-scoped recall')
    expect(overridden).not.toBeNull()
    expect(overridden?.stderr).toContain('Unknown recall option --client-tag')
    if (!scoped.includes('Acme decision')) throw new Error(JSON.stringify({ scoped }))
    expect(scoped).toContain('Shared policy')
    expect(scoped).not.toContain('Globex customer record')
  } finally {
    await fixture.close()
  }
}, 30000)
