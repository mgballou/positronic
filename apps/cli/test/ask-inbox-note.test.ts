import { execFileSync } from 'node:child_process'
import { chmod, readFile, readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import { fileNotes, repository } from '@positronic/runtime'
import { expect, test } from 'vitest'
import { init } from '../src/install.js'
import { readInstanceList } from '../src/instance-list.js'
import type { Command } from '../src/command.js'
import { installFixture } from './install-fixture.js'

const snapshot = async (folder: string): Promise<string[]> => {
  const entries = await readdir(folder, { withFileTypes: true })
  const files: string[] = []
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    const path = join(folder, entry.name)
    if (entry.isDirectory()) files.push(...(await snapshot(path)).map(file => `${entry.name}/${file}`))
    else files.push(`${entry.name}:${(await readFile(path)).toString('base64')}`)
  }
  return files
}

test('positronic ask --note files through target state without changing its repo', async () => {
  const fixture = await installFixture()
  const env = {
    HOME: fixture.home,
    XDG_CONFIG_HOME: join(fixture.home, '.config'),
    XDG_STATE_HOME: join(fixture.home, '.local/state'),
  }
  const folders = new Map<string, string>()
  const run: Command = (program, args, cwd, commandEnv) => {
    if (program === 'herdr' && args.includes('agent') && args.includes('list')) return '{"result":{"agents":[]}}'
    if (program === 'herdr' && args.includes('agent') && args.includes('get')) {
      const name = args.at(-1)!
      return JSON.stringify({ result: { agent: { name, agent: 'codex', cwd: folders.get(name) ?? cwd, interactive_ready: true, agent_status: 'idle' } } })
    }
    return fixture.run(program, args, cwd, commandEnv)
  }
  const install = async (name: string, folder: string): Promise<void> => {
    folders.set(name, folder)
    const answers = [name, folder, 'codex', '', '']
    const result = await init([], async () => answers.shift()!, fixture.home, run, fixture.pkg, '24.0.0', env)
    expect(result.code).toBe(0)
  }

  const asker = join(fixture.root, 'asker')
  const target = join(fixture.root, 'target')
  const stateRoot = join(env.XDG_STATE_HOME, 'positronic')
  const message = 'Please review the release checklist.'

  try {
    await install('asker', asker)
    await install('target', target)
    const listPath = join(env.XDG_STATE_HOME, 'positronic/machine/instances.json')
    const list = await readInstanceList(fixture.home, env)
    await repository('instanceList').write(listPath, {
      ...list,
      instances: list.instances.map(instance => instance.name === 'target'
        ? { ...instance, asks: { from: ['asker'] } }
        : instance),
    })
    const before = await snapshot(target)

    await chmod(target, 0o000)
    let id: string
    try {
      const stdout = execFileSync(process.execPath, [
        '--import', 'tsx', 'apps/cli/src/bin.ts', 'ask', '--folder', asker,
        '--to', 'target', '--note', '--message', message,
      ], { cwd: resolve('.'), env: { ...process.env, ...env }, encoding: 'utf8', timeout: 30000 })
      id = stdout.trim()
    } finally {
      await chmod(target, 0o700)
    }

    expect(id).toMatch(/^[A-Za-z0-9_-]+$/)
    const targetState = join(stateRoot, 'target')
    expect(JSON.parse(await readFile(join(targetState, 'inbox', `${id}.json`), 'utf8'))).toMatchObject({
      id, from: 'asker', to: 'target', text: message,
    })
    await expect(snapshot(target)).resolves.toEqual(before)

    await expect(fileNotes({ name: 'target', stateFolder: targetState, repo: target, asksFrom: ['asker'] }))
      .resolves.toHaveLength(1)
    await expect(snapshot(target)).resolves.toEqual(before)
    expect(JSON.parse(await readFile(join(targetState, 'records/intake', `${id}.json`), 'utf8')))
      .toMatchObject({ id, from: 'asker', to: 'target', text: message })
  } finally {
    await chmod(target, 0o700).catch(() => undefined)
    await fixture.close()
  }
}, 30000)
