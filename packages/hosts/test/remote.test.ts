import { readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

import { paneId } from '@positronic/deciding'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { HostUnreachable, hostFleet, hostStore, memoryScript, parseHosts, readMemory, sharedOrigin } from '../src/index.js'
import { sshHost, localHost } from './fixtures.js'
import { loopback, start } from './loopback.js'
import type { Loopback } from './loopback.js'

let world: Loopback
beforeEach(async () => { world = await loopback() })
afterEach(async () => { await world.cleanup() })

const paneEnv = (env: readonly string[]) => Object.fromEntries(env.map((entry) => entry.split(/=(.*)/s).slice(0, 2)))

it('cleans checkout diagnostics before returning an agent-host failure', async () => {
  const secret = 'fixtureWrappedPayload.fixtureSignature'
  const script = `#!/bin/sh
printf 'fatal: ghs_42_fixtureHeader.\\n${secret}\\n' >&2
exit 1
`
  await writeFile(join(world.root, 'bin', 'git'), script, { mode: 0o755 })
  expect(() => world.ssh(world.hosts[1]!, 'git clone https://example.invalid/repo.git'))
    .toThrow('command failed on host second: fatal: [redacted]')
})

describe('remote start', () => {
  it('reads the second host\'s memory over the transport', () => {
    expect(readMemory('macos', world.ssh(world.hosts[1]!, memoryScript('macos')))).toEqual({ kind: 'ok', freeMiB: 8192 })
  })

  it('makes the checkout from origin and starts the agent with the host\'s own config folders', async () => {
    const started = await start(world, 'row-one')
    expect(started).toMatchObject({ host: 'second', runner: 'ssh:second:agent-server:p1' })
    const herdr = await world.herdr()
    const pane = herdr.panes['p1']!
    expect(pane.cwd).toMatch(new RegExp(`^${world.remoteHome}/work/checkouts/repo-[0-9a-f]{8}/row-one$`))
    expect(await readFile(join(pane.cwd, 'README.md'), 'utf8')).toBe('a repository\n')
    expect(world.git(['remote', 'get-url', 'origin'], pane.cwd).trim()).toBe('git@example.invalid:work/repo.git')
    expect(world.git(['symbolic-ref', '--short', 'HEAD'], pane.cwd).trim()).toBe('work')
    const env = paneEnv(pane.env)
    expect(env['CLAUDE_CONFIG_DIR']).toBe(`${world.remoteHome}/.config/positronic/hosts/second/claude`)
    expect(env['CODEX_HOME']).toBe(`${world.remoteHome}/.config/positronic/hosts/second/codex`)
    expect(JSON.stringify(pane)).not.toContain(world.home)
    const trust = JSON.parse(await readFile(join(env['CLAUDE_CONFIG_DIR']!, '.claude.json'), 'utf8'))
    expect(trust.projects[pane.cwd]).toEqual({ hasTrustDialogAccepted: true })
    expect(existsSync(join(world.remoteHome, '.claude'))).toBe(false)
    expect(herdr.started).toEqual([{ name: 'row-one', kind: 'claude', args: ['--model', 'a-model'] }])
  })

  it.each([
    ['claude-code', 'claudeConfigDir', '.claude'],
    ['codex', 'codexHome', '.codex'],
  ] as const)('refuses a default folder alias for %s', async (harness, key, directory) => {
    const hosts = parseHosts([localHost(), sshHost({ [key]: `${world.remoteHome}/./${directory}` })])
    const fleet = hostFleet({ ...world.options, hosts })
    await expect(start({ ...world, fleet }, 'row-one', harness)).rejects.toThrow('default')
    expect(existsSync(join(world.remoteHome, directory))).toBe(false)
    expect((await world.herdr()).started).toEqual([])
  })

  it('briefs the agent with its own paths, how to push and where to write the sentinel', async () => {
    await start(world, 'row-one')
    const prompt = (await world.herdr()).prompts[0]!.text
    expect(prompt).toContain('Add a line to README.md.')
    expect(prompt).toContain('git push origin work')
    expect(prompt).toContain(`${world.remoteHome}/work/sentinels/sample/row-one.json`)
    expect(prompt).not.toContain(world.home)
    await world.fleet.runtime.sendPrompt('row-one', 'Carry on.')
    expect((await world.herdr()).prompts[1]!.text).toBe('Carry on.')
  })

  it('quotes a branch name that a shell would otherwise run', async () => {
    world.git(['checkout', '-q', '-b', 'fix$(false)'], world.checkout)
    world.git(['push', '-q', 'origin', 'fix$(false)'], world.checkout)
    await start(world, 'row-one')
    expect(world.git(['symbolic-ref', '--short', 'HEAD'], (await world.herdr()).panes['p1']!.cwd).trim()).toBe('fix$(false)')
    expect((await world.herdr()).prompts[0]!.text).toContain("git push origin 'fix$(false)'`")
  })

  it('replaces this machine\'s folder grants with the checkout\'s own for Codex', async () => {
    await start(world, 'row-one', 'codex')
    const { args } = (await world.herdr()).started[0]!
    expect(args).toContain('.git/objects')
    expect(args).toContain(`${world.remoteHome}/work/sentinels/sample`)
    expect(args.join(' ')).not.toContain('/somewhere/here')
    const home = `${world.remoteHome}/.config/positronic/hosts/second/codex`
    expect(await readFile(join(home, 'config.toml'), 'utf8')).toContain('trust_level = "trusted"')
  })

  it('makes no second pane when started again', async () => {
    const first = await start(world, 'row-one')
    const again = await world.fleet.runtime.launch(first.request)
    expect(again.runner).toBe(first.runner)
    const herdr = await world.herdr()
    expect(Object.keys(herdr.panes)).toHaveLength(1)
    expect(herdr.started).toHaveLength(1)
  })

  it('moves an earlier sentinel aside rather than reading it as this start\'s', async () => {
    const first = await start(world, 'row-one')
    const record = (await hostStore(world.state).read('row-one'))!
    await writeFile(record.sentinel!, 'old\n')
    await world.fleet.runtime.closeWorkspace('row-one')
    await start(world, 'row-one')
    expect(first.host).toBe('second')
    expect(existsSync(record.sentinel!)).toBe(false)
  })

})

describe('remote stop and fallbacks', () => {
  it('stops the pane and leaves the checkout and its pushed branch', async () => {
    const started = await start(world, 'row-one')
    const cwd = (await world.herdr()).panes['p1']!.cwd
    const head = world.git(['rev-parse', 'work'], world.bare).trim()
    await world.fleet.runtime.closeWorkspace('row-one', paneId(started.runner))
    expect((await world.herdr()).panes).toEqual({})
    expect(existsSync(join(cwd, 'README.md'))).toBe(true)
    expect(world.git(['rev-parse', 'work'], world.bare).trim()).toBe(head)
    expect(world.local.closed).toEqual([])
  })

  it('falls back to tmux when no herdr server answers', async () => {
    await world.set('no-herdr', '')
    const log = join(world.root, 'tmux.log')
    await writeFile(join(world.env['LOOPBACK_BIN']!, 'tmux'),
      `#!/bin/sh\nprintf '%s\\n' "$1" >> "${log}"\ncase "$1" in has-session) [ -f "${log}.on" ] ;; new-session) touch "${log}.on" ;; capture-pane) echo ready ;; kill-session) rm -f "${log}.on" ;; esac\n`,
      { mode: 0o755 })
    const started = await start(world, 'row-one')
    expect(started.runner).toBe('ssh:second:tmux:positronic-sample-row-one')
    expect(await world.fleet.runtime.observePane(paneId(started.runner), 'row-one')).toEqual({ kind: 'open', screen: 'ready\n' })
    await world.fleet.runtime.closeWorkspace('row-one')
    expect(await readFile(log, 'utf8')).toContain('kill-session')
  })

  it('keeps a local row on this machine\'s runtime', async () => {
    world.memory.localMiB = 64_000
    const started = await start(world, 'row-one')
    expect(started).toMatchObject({ host: 'here', runner: 'local-row-one' })
    expect(world.local.prompts).toEqual([{ name: 'row-one', text: 'Add a line to README.md.' }])
    expect((await world.herdr()).panes).toEqual({})
  })

  it('throws unreachable, not a command failure, when the host does not answer', async () => {
    await world.down(true)
    expect(() => world.ssh(world.hosts[1]!, 'true')).toThrow(HostUnreachable)
  })
})

describe('which rows may leave', () => {
  const why = async (over: Parameters<Loopback['row']>[1]) => {
    world.memory.localMiB = 0
    const placement = await world.fleet.wouldPlace(world.row('row-one', over))
    return placement.refusals.find((entry) => entry.host === 'second')?.why ?? null
  }

  it('accepts a clean checkout of a shared origin', async () => {
    expect(await why({})).toBeNull()
  })

  it('refuses a folder outside git, a dirty checkout and an unpushed commit', async () => {
    expect(await why({ cwd: world.home })).toBe('its folder is not a git checkout')
    await writeFile(join(world.checkout, 'README.md'), 'changed\n')
    expect(await why({})).toBe('its checkout has uncommitted changes')
    world.git(['commit', '-q', '--no-gpg-sign', '-am', 'local only'], world.checkout)
    expect(await why({})).toBe('its branch has commits that are not pushed to origin')
  })

  it('refuses a prompt or agent that needs this machine\'s files', async () => {
    expect(await why({ prompt: `Read ${world.home}/notes.md first.` })).toContain('outside the checkout')
    expect(await why({ prompt: 'Read ~/notes.md first.' })).toContain('outside the checkout')
    expect(await why({ prompt: `Edit ${world.checkout}/README.md.` })).toBeNull()
    expect(await why({ needs: { kind: 'claude', sourceFiles: true, poolSettings: false, env: {} } })).toBe('its agent sources a file on this machine')
    expect(await why({ needs: { kind: 'pi', sourceFiles: false, poolSettings: false, env: {} } })).toContain('claude and codex')
  })

  it('knows an origin another machine can reach', () => {
    for (const url of ['https://example.invalid/a/b.git', 'ssh://git@example.invalid/a/b', 'git@example.invalid:a/b.git']) expect(sharedOrigin(url)).toBe(true)
    for (const url of ['/path/to/repo.git', '../repo', 'file:///path/to/repo', 'C:\\repo', 'ext::sh -c true']) expect(sharedOrigin(url)).toBe(false)
  })

  it('checks a host\'s room again when an earlier placement there never started anything', async () => {
    const row = world.row('row-one', { pin: 'second' })
    expect(await world.fleet.place(row)).toMatchObject({ kind: 'place', host: 'second' })
    await world.set('level', '4\n')
    expect(await world.fleet.place(row)).toMatchObject({ kind: 'wait', why: 'pinned to second: memory pressure is critical' })
  })

  it('counts an agent it just started against the next reading', async () => {
    world.memory.localMiB = 0
    await world.set('memory_pressure', 'The system has 17179869184 (1048576 pages with a page size of 16384).\nSystem-wide memory free percentage: 25%\n')
    await start(world, 'row-one')
    const second = await world.fleet.wouldPlace(world.row('row-two'))
    expect(second).toMatchObject({ kind: 'place' })
    await start(world, 'row-two')
    expect(await world.fleet.wouldPlace(world.row('row-three'))).toMatchObject({ kind: 'wait' })
  })
})

describe('two starts at once', () => {
  const pinned = (name: string) => world.row(name, { pin: 'second' })
  const lastSlot = (shell = world.options.shell) => hostFleet({
    ...world.options, shell, hosts: world.hosts.map(host => ({ ...host, maxAgents: 1 })),
  })

  it('keeps the last slot when the reply to agent start is lost', async () => {
    const fleet = lastSlot((host, script, timeout) => {
      const result = world.options.shell(host, script, timeout)
      if (script.includes("'agent' 'start'")) throw new HostUnreachable()
      return result
    })
    expect(await fleet.place(pinned('row-one'))).toMatchObject({ kind: 'place' })
    await expect(fleet.runtime.launch({
      name: 'row-one', harness: 'claude-code', command: 'claude', args: [], env: {}, cwd: world.checkout,
    })).rejects.toThrow(HostUnreachable)
    expect(await hostStore(world.state).read('row-one')).toMatchObject({ pane: null, mux: 'agent-server', ended: false })
    expect((await world.herdr()).agents).toHaveProperty('row-one')
    const next = pinned('row-two')
    expect(await fleet.wouldPlace(next)).toMatchObject({ kind: 'wait' })
    world.clock.now += 121_000
    expect(await fleet.place(next)).toMatchObject({ kind: 'wait' })
    world.clock.now += 900_000
    expect(await fleet.place(next)).toMatchObject({ kind: 'wait' })
    const silent = lastSlot((host, script, timeout) => {
      if (script.includes("'agent' 'list'")) throw new HostUnreachable()
      return world.options.shell(host, script, timeout)
    })
    expect(await silent.place(next)).toMatchObject({ kind: 'wait', why: 'pinned to second: at maxAgents' })
    await writeFile(join(world.root, 'herdr.json'), JSON.stringify({ ...await world.herdr(), agents: {} }))
    expect(await fleet.place(next)).toMatchObject({ kind: 'place' })
  })

  it('reserves the slot and memory while a first clone is still in progress', async () => {
    const fleet = lastSlot()
    const store = hostStore(world.state)
    expect(await fleet.place(pinned('row-one'))).toMatchObject({ kind: 'place' })
    // The multiplexer probe has returned but prepareCheckout has not.
    await store.write({ ...(await store.read('row-one'))!, mux: 'agent-server' })
    const next = pinned('row-two')
    world.clock.now += 121_000
    expect(await fleet.place(next)).toMatchObject({ kind: 'wait', why: 'pinned to second: at maxAgents' })
    world.clock.now += 178_000
    expect(await fleet.place(next)).toMatchObject({ kind: 'wait' })
    expect((await store.status())['second']?.reading).toEqual({ kind: 'ok', freeMiB: 8192 - 1024 })
    world.clock.now += 900_000
    expect(await fleet.place(next)).toMatchObject({ kind: 'place' })
  })

  it('gives the last slot on a host to one row and holds the other', async () => {
    const one = await loopback({ hosts: [localHost(), sshHost({ maxAgents: 1 })] })
    try {
      // Two engines over one state folder, as two lanes of an instance are.
      const placements = await Promise.all([
        hostFleet(one.options).place(one.row('row-one', { pin: 'second' })),
        hostFleet(one.options).place(one.row('row-two', { pin: 'second' })),
      ])
      expect(placements.map((placement) => placement.kind).sort()).toEqual(['place', 'wait'])
      expect(await hostStore(one.state).all()).toHaveLength(1)
    } finally { await one.cleanup() }
  })
})
