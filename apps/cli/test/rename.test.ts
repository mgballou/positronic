import * as runtimeFiles from '../../../packages/runtime/src/files.js'
import { checkRecallJob, installRecallJob } from '../src/recall-index.js'
import { repository } from '@positronic/runtime'
import { defaultLocksRoot, machineLocks } from '@positronic/locks'
import { claimDaemon, runClaimResource } from '../../daemon/src/claim.js'
import { renameCommand } from '../src/rename.js'
import { doctor } from '../src/doctor.js'
import { readInstanceList } from '../src/instance-list.js'
import type { Command } from '../src/command.js'
import { spawnSync } from 'node:child_process'
import { mkdir, readFile, readlink, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { expect, test, vi } from 'vitest'
import { init } from '../src/install.js'
import { readConfig, writeConfig } from '../src/install-config.js'
import { installFixture } from './install-fixture.js'
import { hashes } from '../src/adoption-safety.js'
import { stateDir } from '../src/control.js'
import { skillFolders } from '../src/skills.js'

async function setup() {
  const fixture = await installFixture()
  const { home, folder, run, pkg, root } = fixture
  const env = { HOME: home, XDG_STATE_HOME: join(home, 'state'), XDG_CONFIG_HOME: join(home, '.config'), PATH: root }
  await mkdir(join(home, '.local/bin'), { recursive: true })
  await symlink(join(root, 'herdr'), join(home, '.local/bin/herdr'))
  await writeFile(join(root, 'herdr'), '', { mode: 0o755 })
  const answers = ['nova', folder, 'codex', '', 'night@23:00-07:00']
  const result = await init([], async () => answers.shift()!, home, (tool, args) => tool.endsWith('/node') ? 'v24.0.0' : run(tool, args), pkg, '24.0.0', env)
  expect(result.code, result.stdout + result.stderr).toBe(0)
  const link = join(home, '.local/bin/positronic')
  await mkdir(dirname(link), { recursive: true })
  await symlink((await readConfig(folder)).runtime!, link)
  const state = stateDir('nova', env, home)
  await mkdir(join(state, 'runs/past'), { recursive: true })
  await writeFile(join(state, 'runs/past/log.jsonl'), 'history\n')
  await writeFile(join(root, 'herdr'), `#!/bin/sh
echo '{"result":{"agents":[{"name":"nova","pane_id":"p1","cwd":"${folder}"},{"name":"nova-runner","pane_id":"p2","cwd":"${folder}"}]}}'
`, { mode: 0o755 })
  for (const tool of ['systemctl', 'launchctl']) await writeFile(join(root, tool), '#!/bin/sh\ncase "$*" in *orbit*|*recall-index*) case "$1" in print) exit 113;; esac; exit 4;; esac\nexit 0\n', { mode: 0o755 })
  const cli = (...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', resolve('apps/cli/src/bin.ts'), 'rename', ...args, '--folder', folder], { env, encoding: 'utf8' })
  return { ...fixture, cli, env, link, state }
}

test('rename --check describes the installed changes without writing', async () => {
  const { cli, home, folder, close } = await setup()
  try {
    const before = [await hashes(home), await hashes(folder)]
    const preview = cli('orbit', '--check')
    expect(preview.status, preview.stderr).toBe(0)
    for (const item of ['orbit-runner', 'instances.json', 'asking-orbit', 'roles-orbit', 'dev.positronic.orbit.night', 'state/positronic/orbit', 'releases', '.local/bin/positronic', 'CAPABILITIES.md']) expect(preview.stdout).toContain(item)
    expect([await hashes(home), await hashes(folder)]).toEqual(before)
  } finally { await close() }
}, 30000)

async function installed() {
  const fixture = await setup()
  const { home, env, folder, calls } = fixture
  const panes = [{ name: 'nova', pane_id: 'p1', cwd: folder }, { name: 'nova-runner', pane_id: 'p2', cwd: folder }]
  const loaded = new Set(['dev.positronic.nova.night'])
  let serial = 2
  const run: Command = (tool, args) => {
    const label = args.at(-1)?.match(/dev\.positronic\.[a-z]+\.[a-z-]+/)?.[0]
    if (label && (tool === 'systemctl' || tool === 'launchctl')) {
      if (args.includes('enable') || args.includes('bootstrap')) loaded.add(label)
      if (args.includes('disable') || args.includes('bootout')) loaded.delete(label)
      if ((args.includes('print') || args.includes('is-active') || args.includes('is-enabled')) && !loaded.has(label)) {
        throw Object.assign(new Error('not loaded'), { status: tool === 'launchctl' ? 113 : 4 })
      }
    }
    if (tool.endsWith('/node')) return 'v24.0.0'
    if (args.includes('create')) {
      calls.push([tool, ...args])
      return JSON.stringify({ result: { root_pane: { pane_id: 'p' + ++serial } } })
    }
    if (args.includes('start')) {
      panes.push({ name: args[args.indexOf('start') + 1]!, pane_id: args[args.indexOf('--pane') + 1]!, cwd: folder })
      return ''
    }
    if (args.includes('close')) {
      const index = panes.findIndex(pane => pane.pane_id === args.at(-1))
      if (index >= 0) panes.splice(index, 1)
      return ''
    }
    if (args.includes('list')) return JSON.stringify({ result: { agents: panes } })
    if (args.includes('get') && !panes.some(p => p.name === args.at(-1))) throw new Error('missing pane')
    return fixture.run(tool, args)
  }
  calls.length = 0
  const rename = (name = 'orbit', execute = run) => renameCommand([name, '--folder', folder], home, env, execute)
  return { ...fixture, run, rename, panes, loaded }
}

test('rename moves history, release and both panes and passes doctor with a loaded lane', async () => {
  const { home, folder, env, link, run, pkg, rename, close, calls, panes } = await installed()
  try {
    const result = await rename()
    expect(result.code, result.stderr).toBe(0)
    const config = await readConfig(folder)
    expect(config).toMatchObject({ name: 'orbit', session: 'nova' })
    expect(panes.map(p => p.name)).toEqual(['orbit', 'orbit-runner'])
    expect(calls.filter(call => call.includes('create') && call.includes('POSITRONIC_INSTANCE=orbit'))).toHaveLength(2)
    expect(await readlink(link)).toBe(config.runtime)
    expect(await readFile(join(stateDir('orbit', env, home), 'runs/past/log.jsonl'), 'utf8')).toBe('history\n')
    expect((await readInstanceList(home, env)).instances).toMatchObject([{ name: 'orbit', chatRole: 'orbit' }])
    expect(calls.some(call => (call.includes('disable') || call.includes('bootout')) && call.join(' ').includes('dev.positronic.nova.night'))).toBe(true)
    expect(calls.some(call => (call.includes('enable') || call.includes('bootstrap')) && call.join(' ').includes('dev.positronic.orbit.night'))).toBe(true)
    const health = await doctor(folder, home, run, pkg, env)
    expect(health.code, health.stdout).toBe(0)
    expect((await rename()).code).toBe(0)
  } finally { await close() }
})

test('a failed scheduler load restores the original installation and permits retry', async () => {
  const { rename, run, folder, home, panes, close } = await installed()
  try {
    const before = [await hashes(home), await hashes(folder)]
    const result = await rename('orbit', (tool, args) => {
      if ((args.includes('enable') || args.includes('bootstrap')) && args.join(' ').includes('orbit.night')) throw new Error('load failed')
      return run(tool, args)
    })
    expect(result.stderr).toContain('load failed')
    expect([await hashes(home), await hashes(folder)]).toEqual(before)
    expect(panes.map(p => p.name)).toEqual(['nova', 'nova-runner'])
    expect((await rename()).code).toBe(0)
  } finally { await close() }
})

test('invalid names, occupied state and a live run refuse the rename', async () => {
  const { rename, run, home, env, folder, close } = await installed()
  try {
    expect((await rename('../other')).stderr).toContain('Invalid')
    await mkdir(stateDir('used', env, home))
    expect((await rename('used')).stderr).toContain('taken')
    const locks = machineLocks({ instance: 'nova', root: defaultLocksRoot(env, home) })
    const held = await locks.acquire({ kind: 'resource', resource: runClaimResource('nova', 'past') })
    if (held.kind === 'busy') throw new Error('fixture lock busy')
    try {
      const schedulerChanges: string[][] = []
      const refused = await rename('orbit', (tool, args) => {
        if (['systemctl', 'launchctl'].includes(tool)) schedulerChanges.push([...args])
        return run(tool, args)
      })
      expect(refused.stderr).toContain('Active run')
      expect(schedulerChanges).toEqual([])
    } finally { await held.lock.release() }
    expect((await readConfig(folder)).name).toBe('nova')
  } finally { await close() }
})

test('retry after interrupted rollback restores the old jobs and keeps a peer registration', async () => {
  const { home, env, rename, run, folder, loaded, close } = await installed()
  try {
    const fail = await rename('orbit', (tool, args) => {
      if (args.includes('enable') || args.includes('bootstrap')) throw new Error('manager offline')
      return run(tool, args)
    })
    expect(fail.stderr).toContain('Rollback incomplete')
    const list = await readInstanceList(home, env)
    const peer = { ...list.instances[0]!, name: 'peer', session: 'peer', socket: join(home, 'peer.sock'), folder: home, chatRole: 'peer', asks: { from: ['nova'] } }
    await repository('instanceList').write(join(stateDir('machine', env, home), 'instances.json'), { instances: [...list.instances, peer] })
    expect((await rename()).stdout).toContain('Restored nova')
    expect([...loaded]).toEqual(['dev.positronic.nova.night'])
    expect((await readConfig(folder)).name).toBe('nova')
    expect((await readInstanceList(home, env)).instances).toContainEqual(peer)
    expect((await rename('peer')).stderr).toContain('registered')
    expect((await rename()).code).toBe(0)
    expect((await readInstanceList(home, env)).instances).toContainEqual({ ...peer, asks: { from: ['orbit'] } })
  } finally { await close() }
})

test('an occupied scheduler label blocks rename even without a file', async () => {
  const { rename, loaded, close } = await installed()
  try {
    loaded.add('dev.positronic.orbit.night')
    expect((await rename()).stderr).toContain('taken')
  } finally { await close() }
})

test('recall follows the new release and local skill edits survive', async () => {
  const { home, env, folder, run, rename, loaded, close } = await installed()
  try {
    const platform = process.platform === 'darwin' ? 'darwin' : 'linux'
    const old = await readConfig(folder)
    old.recall = { memex: { root: join(folder, 'recall'), claude: join(home, 'claude'), clis: [], exclude: [], embeddings: true, schedule: { every: 'day', hour: 18 } } }
    await writeConfig(old)
    await installRecallJob(old, home, platform, process.execPath, old.runtime!, run)
    const edited = join(home, '.agents/skills/roles-nova/SKILL.md')
    await writeFile(edited, 'Local edits')
    const otherRoot = (await skillFolders(old, home, env)).find(root => basename(dirname(root)) !== '.agents')!
    await rm(otherRoot, { recursive: true, force: true })
    const result = await rename()
    expect(result.code, result.stderr).toBe(0)
    expect(await readFile(edited, 'utf8')).toBe('Local edits')
    expect(await readFile(join(otherRoot, 'roles-orbit/SKILL.md'), 'utf8')).toContain('orbit')
    await checkRecallJob(await readConfig(folder), home, platform)
    expect([...loaded].sort()).toEqual(['dev.positronic.orbit.night', 'dev.positronic.orbit.recall-index'])
  } finally { await close() }
})

test.each(['missing dispatcher', 'missing service', 'all files missing'])('a loaded recall job with %s blocks rename before writes', async missing => {
  const { home, folder, run, rename, loaded, close } = await installed()
  try {
    const platform = process.platform === 'darwin' ? 'darwin' : 'linux'
    if (platform === 'darwin' && missing === 'missing service') return
    const old = await readConfig(folder)
    old.recall = { memex: { root: join(folder, 'recall'), claude: join(home, 'claude'), clis: [], exclude: [], embeddings: true, schedule: { every: 'day', hour: 18 } } }
    await writeConfig(old)
    const paths = await installRecallJob(old, home, platform, process.execPath, old.runtime!, run)
    for (const path of paths) {
      if (missing === 'all files missing' || path.endsWith(missing === 'missing service' ? '.service' : platform === 'linux' ? '.timer' : '.plist')) await unlink(path)
    }
    const before = [await hashes(home), await hashes(folder)]
    expect((await rename()).stderr).toContain('Missing recall job')
    expect([await hashes(home), await hashes(folder)]).toEqual(before)
    expect(loaded.has('dev.positronic.nova.recall-index')).toBe(true)
  } finally { await close() }
})

test('recovery preserves a peer command link and a local destination skill', async () => {
  const { home, link, rename, run, close } = await installed()
  try {
    expect((await rename('orbit', (tool, args) => {
      if (args.includes('enable') || args.includes('bootstrap')) throw new Error('manager offline')
      return run(tool, args)
    })).stderr).toContain('Rollback incomplete')
    const target = join(home, '.local/share/positronic/peer/releases/current/bin/positronic.mjs')
    await unlink(link)
    await symlink(target, link)
    const local = join(home, '.agents/skills/roles-orbit/SKILL.md')
    await mkdir(dirname(local), { recursive: true })
    await writeFile(local, 'Local skill')
    expect((await rename()).stdout).toContain('Restored nova')
    expect.soft(await readlink(link)).toBe(target)
    expect(await readFile(local, 'utf8')).toBe('Local skill')
  } finally { await close() }
})

test('a weekly run claiming during the move is refused before it can open a log', async () => {
  const { home, env, state, rename, close } = await installed()
  const original = runtimeFiles.moveDirectory
  let refused = false
  const move = vi.spyOn(runtimeFiles, 'moveDirectory').mockImplementation(async (from, to) => {
    if (from === state) {
      const locks = machineLocks({ instance: 'nova', root: defaultLocksRoot(env, home) })
      try {
        const claims = await claimDaemon(locks, { instance: 'nova', lane: 'night/window', run: 'weekly-window', shared: true }, { folder: state, now: Date.now })
        if (!('kind' in claims)) await claims.release()
      } catch (error) {
        if (!(error instanceof Error) || !error.message.includes('being renamed')) throw error
        refused = true
      }
    }
    await original(from, to)
  })
  try {
    const result = await rename()
    expect(result.code, result.stderr).toBe(0)
    expect(refused).toBe(true)
  } finally {
    move.mockRestore()
    await close()
  }
})

test('weekly claims can overlap and even a claim without a run log blocks rename', async () => {
  const { home, env, state, rename, close } = await installed()
  const locks = machineLocks({ instance: 'nova', root: defaultLocksRoot(env, home) })
  const first = await claimDaemon(locks, { instance: 'nova', lane: 'night/first', run: 'weekly-first', shared: true }, { folder: state, now: Date.now })
  if ('kind' in first) throw new Error('unexpected first claim')
  try {
    const second = await claimDaemon(locks, { instance: 'nova', lane: 'night/second', run: 'weekly-second', shared: true }, { folder: state, now: Date.now })
    if ('kind' in second) throw new Error('unexpected second claim')
    try { expect((await rename()).stderr).toContain('Active run') } finally { await second.release() }
  } finally {
    await first.release()
    await close()
  }
})

test('the installed command stays reachable immediately after moving the release', async () => {
  const { folder, link, rename, close } = await installed()
  const release = join(dirname(link), '../share/positronic/nova')
  const original = runtimeFiles.moveDirectory
  let reachable = false
  const move = vi.spyOn(runtimeFiles, 'moveDirectory').mockImplementation(async (from, to) => {
    await original(from, to)
    if (from === resolve(release)) {
      reachable = spawnSync(process.execPath, [link], { encoding: 'utf8' }).status === 0
      throw new Error('interrupted after moving release')
    }
  })
  try {
    expect((await rename()).stderr).toContain('interrupted after moving release')
    expect(reachable).toBe(true)
    expect(await readlink(link)).toBe((await readConfig(folder)).runtime)
  } finally {
    move.mockRestore()
    await close()
  }
})
