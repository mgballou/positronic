import { chmod, cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ReleaseRestart } from '../../daemon/src/release-restart.js'
import type { ReleaseCheck } from '../../daemon/src/release-restart.js'
import type { Command } from '../src/command.js'
import { fencePath } from '../src/cutover-marker.js'
import { doctor } from '../src/doctor.js'
import { init } from '../src/install.js'
import { questions, readConfig, writeConfig } from '../src/install-config.js'
import { pinnedRuntime } from '../src/release-pin.js'
import { checkRelease, latestNewerRc, recoverRelease } from '../src/scheduled-release.js'
import type { ReleaseDependencies } from '../src/scheduled-release.js'
import { jobDirectory, jobFiles } from '../src/scheduler-files.js'
import { repointJobs } from '../src/scheduler.js'
import { stableNode } from '../src/stable-node.js'
import { upgrade } from '../src/upgrade.js'
import { windowedRun } from '../src/windowed-run.js'
import { installFixture } from './install-fixture.js'

const open: (() => Promise<void>)[] = []
// The job files carry this process's PATH, and the tests rewrite release versions in them,
// so no release installed on the host may be on it. A Homebrew Node needs its link folder here.
beforeEach(async () => {
  const node = await stableNode(process.execPath, process.env)
  vi.stubEnv('PATH', [dirname(node), '/usr/bin', '/bin'].join(delimiter))
})
afterEach(async () => {
  vi.unstubAllEnvs()
  for (const close of open.splice(0)) await close()
})

const stamp = (tag: string, commit: string) => ({ commit: commit.repeat(40), branch: 'main', dirty: false, tag })
const asset = (version: string) => [{ name: `positronic-${version}.tgz`, browser_download_url: `https://assets.invalid/${version}.tgz` }]
const green = { code: 0, stdout: 'green config\n', stderr: '' }

/** An instance on rc.3 with a night lane loaded, and rc.4 published. */
async function setup(bin = '#!/usr/bin/env node\n') {
  const fixture = await installFixture()
  open.push(fixture.close)
  await writeFile(join(fixture.pkg, 'package.json'), JSON.stringify({ version: '0.1.0-rc.3', stamp: stamp('v0.1.0-rc.3', 'a') }))
  const answers = ['nova', fixture.folder, 'codex', '', 'night@23:00-08:00']
  await init([], async () => answers.shift()!, fixture.home, fixture.run, fixture.pkg, '24.0.0', {})
  const candidate = join(fixture.root, 'candidate')
  await cp(fixture.pkg, candidate, { recursive: true })
  await writeFile(join(candidate, 'bin/positronic.mjs'), bin)
  await writeFile(join(candidate, 'package.json'), JSON.stringify({ version: '0.1.0-rc.4', stamp: stamp('v0.1.0-rc.4', 'b') }))
  const asked: string[] = []
  const deps: ReleaseDependencies = {
    fetch: async input => {
      asked.push(String(input))
      return String(input).includes('api.github.com')
        ? new Response(JSON.stringify([{ tag_name: 'v0.1.0-rc.4', draft: false, prerelease: true, assets: asset('0.1.0-rc.4') }]))
        : new Response(new Uint8Array([1, 2, 3]))
    },
    command: fixture.run, active: async () => [], extract: async () => candidate,
  }
  const apply: ReleaseDependencies['apply'] = (runtime, folder, at) => upgrade(folder, fixture.home, at, true, dirname(dirname(runtime)), fixture.run, 'keep')
  const env = { HOME: fixture.home, PATH: process.env['PATH'], XDG_CONFIG_HOME: join(fixture.home, '.config'), XDG_DATA_HOME: join(fixture.home, '.local/share'), XDG_STATE_HOME: join(fixture.home, '.local/state') }
  const check = (more: ReleaseDependencies = {}) => checkRelease(fixture.folder, fixture.home, env, fixture.pkg, { ...deps, apply, doctor: async () => green, ...more })
  const pin = async () => (await readConfig(fixture.folder)).runtime!
  const jobs = async () => {
    const directory = jobDirectory(fixture.home, process.platform === 'darwin' ? 'darwin' : 'linux')
    return (await Promise.all((await readdir(directory)).map(file => readFile(join(directory, file), 'utf8')))).join('\n')
  }
  fixture.calls.length = 0
  const own = dirname(dirname(await pin()))
  /** Scheduler calls that stop, disable or reload a job: the check runs inside one of those jobs. */
  const unloads = () => fixture.calls.filter(call => ['systemctl', 'launchctl'].includes(call[0]!) && !call.includes('daemon-reload'))
  const pending = () => readFile(join(env.XDG_STATE_HOME, 'positronic/nova/release-pending.json'), 'utf8').catch(() => null)
  const config = () => readFile(join(fixture.folder, 'positronic.config.json'), 'utf8')
  /** Leave what SIGKILL during rc.4's doctor leaves: the pin has moved, the record is there, the job files are still rc.3's. */
  const killed = async (using = apply) => {
    let left = '', moved = ''
    await (await check({ apply: using, doctor: async () => { left = (await pending())!; moved = await config(); return { code: 1, stdout: '', stderr: '' } } })).release()
    await writeFile(join(env.XDG_STATE_HOME, 'positronic/nova/release-pending.json'), left)
    await writeFile(join(fixture.folder, 'positronic.config.json'), moved)
  }
  /** rc.4 writes a setting that rc.3 refuses, as any release does that adds one with a default. */
  const newSetting: typeof apply = async (...args) => {
    const done = await apply!(...args)
    await writeFile(join(fixture.folder, 'positronic.config.json'), JSON.stringify({ ...JSON.parse(await config()) as object, addedInRc4: { on: true } }))
    return done
  }
  return { fixture, env, deps, own, apply, newSetting, killed, config, pending, check, pin, jobs, unloads, asked }
}

describe('the release check before a scheduled run', () => {
  it('installs a newer release, runs that release\'s doctor, and never unloads the job it runs in', async () => {
    const s = await setup()
    const examined: string[] = []
    const before = await s.jobs()
    expect(before).toContain('/releases/0.1.0-rc.3/bin')
    const result = await s.check({ doctor: async runtime => { examined.push(runtime); return green } })
    expect(result).toMatchObject({ runtime: await s.pin(), note: 'Automatic release update 0.1.0-rc.3 -> 0.1.0-rc.4; doctor passed.' })
    expect(await s.pin()).toContain('/releases/0.1.0-rc.4/bin/positronic.mjs')
    expect(examined).toEqual([await s.pin()])
    expect(await s.jobs()).toBe(before.replaceAll('0.1.0-rc.3', '0.1.0-rc.4'))
    expect(s.unloads()).toEqual([])
    await result.release()
  })

  it('leaves the jobs loaded when the run pane is busy, as it is on most nights', async () => {
    const s = await setup()
    const run: typeof s.fixture.run = (program, args) => program === 'herdr' ? '{"result":{"agent":{"agent_status":"working"}}}' : s.fixture.run(program, args)
    await (await s.check({ command: run })).release()
    expect(await s.pin()).toContain('/releases/0.1.0-rc.4/')
    expect(s.unloads()).toEqual([])
  })

  it('does nothing when no newer release is published', async () => {
    const s = await setup()
    const result = await s.check({ fetch: async () => new Response(JSON.stringify([{ tag_name: 'v0.1.0-rc.3', prerelease: true, assets: asset('0.1.0-rc.3') }])) })
    expect(result).toEqual({ release: expect.any(Function) })
    expect(await s.pin()).toContain('/releases/0.1.0-rc.3/')
  })

  it('does not even look for a release while a run is live', async () => {
    const s = await setup()
    const result = await s.check({ active: async () => [{ run: 'night-1', pid: 17 }] })
    expect(result).toEqual({ note: 'Automatic release check skipped: night-1 is live.', release: expect.any(Function) })
    expect(s.asked).toEqual([])
    // It does not keep the lock either: this start may wait hours for that run to make way.
    expect((await s.check({ wait: 0 })).runtime).toContain('/releases/0.1.0-rc.4/')
  })

  it('moves a scheduler that is still on the old release even while a run is live, and changes nothing else', async () => {
    const s = await setup()
    await (await s.check({ apply: s.newSetting })).release()
    const before = await s.config(), asked = s.asked.length
    const result = await checkRelease(s.fixture.folder, s.fixture.home, s.env, s.own, { ...s.deps, active: async () => [{ run: 'night-1', pid: 17 }] })
    expect(result.runtime).toContain('/releases/0.1.0-rc.4/')
    expect(await s.config()).toBe(before)
    expect(s.asked).toHaveLength(asked)
  })

  it('moves the job files only after doctor has passed', async () => {
    const s = await setup()
    const during: (string | null)[] = []
    await (await s.check({ doctor: async () => { during.push(await s.pin(), await s.jobs(), await s.pending()); return green } })).release()
    expect(during[0]).toContain('/releases/0.1.0-rc.4/')
    expect(during[1]).not.toContain('0.1.0-rc.4')
    expect(JSON.parse(during[2]!)).toMatchObject({ version: '0.1.0-rc.4' })
    expect(await s.pending()).toBeNull()
  })

  it('installs nothing when a run goes live during the download', async () => {
    const s = await setup()
    let looks = 0
    const result = await s.check({ active: async () => looks++ === 0 ? [] : [{ run: 'night-1', pid: 17 }] })
    expect(result.runtime).toBeUndefined()
    expect(result.note).toContain('a run became live; using 0.1.0-rc.3')
    // This start may now wait hours for that run, so it does not keep the lock.
    await (await s.check({ wait: 0, active: async () => [{ run: 'night-1', pid: 17 }] })).release()
    expect((await s.check({ wait: 0 })).runtime).toContain('/releases/0.1.0-rc.4/')
  })
})

describe('the release check on an instance that runs agy', () => {
  /** `setup`, with a herdr on the PATH the job files record, which `doctor` looks for. */
  const scheduled = async () => {
    const bin = await mkdtemp(join(tmpdir(), 'positronic-herdr-'))
    open.push(() => rm(bin, { recursive: true, force: true }))
    await writeFile(join(bin, 'herdr'), '#!/bin/sh\n', { mode: 0o755 })
    vi.stubEnv('PATH', [process.env['PATH'], bin].join(delimiter))
    return setup()
  }
  /** The fixture's stub, but a job's Node gives a version, as `doctor` asks each one for it. */
  const scheduledNode = (run: Command): Command =>
    (program, args, cwd) => program.endsWith('node') && args[0] === '--version' ? 'v24.11.0\n' : run(program, args, cwd)
  it('keeps the newer release when the saved agy mode is empty, as the launch line sets the mode', async () => {
    const s = await scheduled()
    await writeConfig({ ...await readConfig(s.fixture.folder), taskAgents: { default: { kind: 'agy' }, byClass: {} } })
    const settings = join(s.fixture.home, '.gemini/antigravity-cli/settings.json')
    await mkdir(dirname(settings), { recursive: true })
    await writeFile(settings, '{"agentMode": ""}')
    // The new release's own doctor, run here against the release the check has just applied.
    const health = (runtime: string, folder: string, env: Parameters<typeof doctor>[4]) => doctor(folder, s.fixture.home, scheduledNode(s.fixture.run), dirname(dirname(runtime)), env)
    const result = await s.check({ doctor: health })
    expect(result.note).toBe('Automatic release update 0.1.0-rc.3 -> 0.1.0-rc.4; doctor passed.')
    expect(await s.pin()).toContain('/releases/0.1.0-rc.4/bin/positronic.mjs')
    expect(await readFile(settings, 'utf8')).toBe('{"agentMode": ""}')
    expect(await s.jobs()).toContain('/releases/0.1.0-rc.4/bin')
    await result.release()
  })

  it('leaves doctor red on a job that runs the previous release once no update is in progress', async () => {
    const s = await scheduled()
    const before = await s.jobs()
    await (await s.check()).release()
    const directory = jobDirectory(s.fixture.home, process.platform === 'darwin' ? 'darwin' : 'linux')
    for (const file of await readdir(directory)) {
      const path = join(directory, file)
      await writeFile(path, (await readFile(path, 'utf8')).replaceAll('0.1.0-rc.4', '0.1.0-rc.3'))
    }
    expect(await s.jobs()).toBe(before)
    const health = await doctor(s.fixture.folder, s.fixture.home, scheduledNode(s.fixture.run), dirname(dirname(await s.pin())), s.env)
    expect(health.stdout).toMatch(/^red lane jobs: .* runs release .*0\.1\.0-rc\.3/m)
  })
})

describe('a release check that fails', () => {
  it('restores the previous release when doctor is red, and gives the red checks as the reason', async () => {
    const s = await setup()
    const before = await s.jobs()
    const result = await s.check({ doctor: async () => ({ code: 1, stdout: 'green config\nred stamp: invalid candidate\n', stderr: '' }) })
    expect(result.runtime).toBeUndefined()
    expect(result.note).toBe('Automatic release 0.1.0-rc.4 failed; using 0.1.0-rc.3: red stamp: invalid candidate')
    expect(await s.pin()).toContain('/releases/0.1.0-rc.3/bin/positronic.mjs')
    expect((await readFile(join(s.fixture.folder, '.positronic-version'), 'utf8')).trim()).toBe('0.1.0-rc.3')
    expect(await readdir(dirname(dirname(dirname(await s.pin()))))).toEqual(['0.1.0-rc.3', '0.1.0-rc.4'])
    expect(await s.jobs()).toBe(before)
    expect(s.unloads()).toEqual([])
  })

  it('restores the previous release when the new one cannot start at all', async () => {
    const s = await setup('#!/usr/bin/env node\nthrow new Error("broken bundle")\n')
    const result = await checkRelease(s.fixture.folder, s.fixture.home, s.env, s.fixture.pkg, s.deps)
    expect(result.note).toContain('broken bundle')
    expect(await s.pin()).toContain('/releases/0.1.0-rc.3/')
  })

  it('puts the pin back when the install fails part way and so does the restore', async () => {
    const s = await setup()
    const result = await s.check({
      apply: async (...args) => { await s.apply!(...args); throw new Error('disk full') },
      restore: async () => { throw new Error('disk still full') },
    })
    expect(result.runtime).toBeUndefined()
    expect(result.note).toBe('Automatic release 0.1.0-rc.4 failed; using 0.1.0-rc.3; restoring it was incomplete: disk still full: disk full')
    expect(await s.pin()).toContain('/releases/0.1.0-rc.3/')
  })

  for (const [kind, health] of [['passes', green], ['fails', { code: 1, stdout: 'red stamp: bad\n', stderr: '' }]] as const) {
    it(`reads no setting it does not know when the new release adds one and its doctor ${kind}`, async () => {
      const s = await setup()
      const before = JSON.parse(await s.config()) as unknown
      const result = await s.check({ apply: s.newSetting, doctor: async () => health })
      if (kind === 'passes') {
        expect(result.runtime).toContain('/releases/0.1.0-rc.4/')
        expect(await s.config()).toContain('addedInRc4')
        expect(await s.jobs()).toContain('/releases/0.1.0-rc.4/')
        // A job that launchd still holds in its old form starts rc.3, which must find rc.4 without reading the rest.
        expect(await pinnedRuntime(JSON.parse(await s.config()) as { name: string }, s.own, s.env, s.fixture.home)).toBe(result.runtime)
      } else {
        expect(result.note).toContain('using 0.1.0-rc.3: red stamp: bad')
        expect(JSON.parse(await s.config())).toEqual(before)
        expect(await s.pin()).toContain('/releases/0.1.0-rc.3/')
      }
    })
  }
})

describe('an update whose check was killed', () => {
  it('undoes an update whose check was killed, says so, and moves no start to it meanwhile', async () => {
    for (const known of [true, false]) {
      const s = await setup()
      const before = JSON.parse(await s.config()) as unknown
      await s.killed(known ? s.apply : s.newSetting)
      expect(await pinnedRuntime(JSON.parse(await s.config()) as { name: string }, s.own, s.env, s.fixture.home)).toBeUndefined()
      const found = await recoverRelease(s.fixture.folder, s.fixture.home, s.env, s.own, s.deps)
      expect(found).toEqual({ note: 'The update to 0.1.0-rc.4 did not finish; its previous release is back.' })
      expect(JSON.parse(await s.config())).toEqual(before)
      expect(await s.jobs()).not.toContain('0.1.0-rc.4')
      expect(await s.pending()).toBeNull()
      expect(await recoverRelease(s.fixture.folder, s.fixture.home, s.env, s.own, s.deps)).toEqual({})
    }
  })

  it('undoes a killed update from a scheduler that is already up, and keeps the reason with the next one', async () => {
    const s = await setup()
    await s.killed()
    const result = await checkRelease(s.fixture.folder, s.fixture.home, s.env, s.own, { ...s.deps, fetch: async () => { throw new Error('offline') } })
    expect(result.note).toMatch(/^The update to 0\.1\.0-rc\.4 did not finish; its previous release is back\. .*offline$/)
    expect(await s.pin()).toContain('/releases/0.1.0-rc.3/')
  })

  it('undoes nothing while a run is live, and leaves the undoing to the previous release', async () => {
    const s = await setup()
    await s.killed()
    const recover = (own: string, more: ReleaseDependencies = {}) => recoverRelease(s.fixture.folder, s.fixture.home, s.env, own, { ...s.deps, ...more })
    expect(await recover(s.own, { active: async () => [{ run: 'night-1', pid: 17 }] })).toEqual({})
    expect(await recover(dirname(dirname(await s.pin())))).toEqual({ runtime: join(s.own, 'bin/positronic.mjs') })
    expect(await s.pin()).toContain('/releases/0.1.0-rc.4/')
  })

  it('keeps the unproven release when the one before it is gone', async () => {
    const s = await setup()
    await s.killed()
    await rm(s.own, { recursive: true })
    expect((await recoverRelease(s.fixture.folder, s.fixture.home, s.env, s.fixture.pkg, s.deps)).note).toContain('the release before it is gone')
    expect(await s.pin()).toContain('/releases/0.1.0-rc.4/')
    expect(await s.pending()).toBeNull()
  })

  it('leaves a release alone that a person has upgraded to since, though its jobs would not load', async () => {
    const s = await setup()
    await s.killed()
    const refused = (program: string, args: string[]) => {
      if (args.includes('enable') || args.includes('bootstrap')) throw new Error('scheduler refused')
      return s.fixture.run(program, args)
    }
    await upgrade(s.fixture.folder, s.fixture.home, s.env, true, join(s.fixture.root, 'candidate'), refused).catch(() => undefined)
    expect(await recoverRelease(s.fixture.folder, s.fixture.home, s.env, s.own, s.deps)).toEqual({})
    expect(await s.pin()).toContain('/releases/0.1.0-rc.4/')
  })

  it('leaves a pin alone that a person moved past the unproven release', async () => {
    const s = await setup()
    await (await s.check()).release()
    await writeFile(join(s.env.XDG_STATE_HOME, 'positronic/nova/release-pending.json'), JSON.stringify({ version: '0.1.0-rc.9', previous: '/gone/bin/positronic.mjs', config: '{}' }))
    await (await s.check()).release()
    expect(await s.pin()).toContain('/releases/0.1.0-rc.4/')
  })
})

describe('a release check that cannot look', () => {
  it('lets the run start when its own lock cannot be read', async () => {
    const s = await setup()
    const held = await s.check({ active: async () => [] })
    const root = join(s.env.XDG_STATE_HOME, 'positronic/machine/locks')
    const [file] = (await readdir(root, { recursive: true })).filter(name => name.includes('release-check'))
    await writeFile(join(root, file!), 'not a lock')
    expect((await s.check()).note).toMatch(/^Automatic release check skipped: /)
    expect(held.runtime).toBeDefined()
  })

  it('lets the run start on the release it has when GitHub does not answer', async () => {
    const s = await setup()
    expect((await s.check({ fetch: async () => { throw new Error('network down') } })).note).toContain('network down')
    expect((await s.check({ fetch: async () => new Response('', { status: 403 }), wait: 0 })).note).toContain('another scheduled start')
  })

  it('leaves an instance alone while a cutover fences it', async () => {
    const s = await setup()
    const fence = fencePath('nova', s.env, s.fixture.home)
    await mkdir(dirname(fence), { recursive: true })
    await writeFile(fence, JSON.stringify({ instance: 'nova', release: 'x', source: {} }))
    expect((await s.check()).note).toContain('fenced for cutover')
    expect(s.asked).toEqual([])
  })
})

describe('moving between installed releases', () => {
  it('holds a second scheduled start until the first has its claim, then moves it to the same release', async () => {
    const s = await setup()
    const own = dirname(dirname(await s.pin()))
    const first = await s.check()
    let settled = false
    const second = checkRelease(s.fixture.folder, s.fixture.home, s.env, own, { active: async () => [], fetch: async () => { throw new Error('must not look again') } }).finally(() => { settled = true })
    await new Promise(done => setTimeout(done, 600))
    expect(settled).toBe(false)
    await first.release()
    const moved = await second
    expect(moved.runtime).toBe(first.runtime)
    await moved.release()
  })

  it('hands over only between installed releases of one instance', async () => {
    const s = await setup()
    const config = await readConfig(s.fixture.folder)
    const own = dirname(dirname(config.runtime!)), at = [s.env, s.fixture.home] as const
    expect(await pinnedRuntime(config, own, ...at)).toBeUndefined()
    expect(await pinnedRuntime(config, s.fixture.pkg, ...at)).toBeUndefined()
    await (await s.check()).release()
    const moved = await readConfig(s.fixture.folder)
    expect(await pinnedRuntime(moved, own, ...at)).toBe(moved.runtime)
    expect(await pinnedRuntime({ ...moved, runtime: '/gone/bin/positronic.mjs' }, own, ...at)).toBeUndefined()
  })

  it('selects the newest published rc by number, across base versions, and ignores drafts and stable releases', () => {
    const release = (version: string, more = {}) => ({ tag_name: `v${version}`, prerelease: true, assets: asset(version), ...more })
    const list = [release('0.1.0-rc.9'), release('0.1.0-rc.11'), release('0.1.0-rc.12', { draft: true }), release('0.1.0-rc.13', { assets: [] }), release('0.1.0', { prerelease: false })]
    expect(latestNewerRc(list, '0.1.0-rc.3')?.version).toBe('0.1.0-rc.11')
    expect(latestNewerRc([...list, release('0.2.0-rc.1')], '0.1.0-rc.3')?.version).toBe('0.2.0-rc.1')
    expect(latestNewerRc(list, '0.2.0-rc.1')).toBeNull()
    expect(latestNewerRc(list, '0.1.0')).toBeNull()
  })
})

for (const platform of ['linux', 'darwin'] as const) {
  it(`names the new release in ${platform} job files and leaves every other job alone`, async () => {
    const s = await setup()
    const home = join(s.fixture.root, 'jobs'), directory = jobDirectory(home, platform), config = await readConfig(s.fixture.folder)
    await mkdir(directory, { recursive: true })
    const files = jobFiles(config, config.lanes[0]!, '/usr/bin/node', config.runtime!, platform, `${dirname(config.runtime!)}:/usr/bin`)
    for (const [file, text] of Object.entries(files)) await writeFile(join(directory, file), text)
    const other = `ExecStart=${config.runtime!}\n`
    await writeFile(join(directory, 'dev.positronic.nova.sweep.service'), other)
    const calls: string[][] = []
    await repointJobs(config, home, platform, config.runtime!.replace('rc.3', 'rc.12'), (program, args) => { calls.push([program, ...args]); return '' })
    for (const [file, text] of Object.entries(files)) expect(await readFile(join(directory, file), 'utf8')).toBe(text.replaceAll('rc.3', 'rc.12'))
    expect(await readFile(join(directory, 'dev.positronic.nova.sweep.service'), 'utf8')).toBe(other)
    expect(calls).toEqual(platform === 'linux' ? [['systemctl', '--user', 'daemon-reload']] : [])
  })
}

describe('a windowed lane and its release check', () => {
  const NOW = new Date(2026, 11, 6, 23, 30).getTime()
  const lane = async () => {
    const root = await mkdtemp(join(tmpdir(), 'positronic-release-lane-'))
    open.push(() => rm(root, { recursive: true, force: true }))
    const home = join(root, 'home'), folder = join(root, 'instance'), state = join(root, 'state'), bin = join(root, 'bin')
    for (const directory of [home, folder, bin]) await mkdir(directory)
    await writeFile(join(bin, 'herdr'), '#!/bin/sh\necho \'{"result":{}}\'\n')
    await chmod(join(bin, 'herdr'), 0o755)
    const answers = ['nova', folder, 'codex', '', 'night@23:00-08:00']
    await writeConfig(await questions(async () => answers.shift()!, home))
    const config = await readConfig(folder)
    const daemon = { probeHarness: async () => {}, sendPrompt: async () => {}, reportBack: { resolver: { resolve: () => null }, deliver: async () => {} } }
    const runs = join(state, 'positronic', 'nova', 'runs')
    const released: number[] = []
    const checks: number[] = []
    const start = (found: Omit<ReleaseCheck, 'release'>, at = NOW, firedAt = at, interruptCheck = false) => {
      const abort = new AbortController()
      let clockReads = 0
      return windowedRun(config, config.lanes[0]!, {
        env: { ...process.env, HOME: home, XDG_STATE_HOME: state }, firedAt, signal: abort.signal, daemon,
        // The first read selects the window. The next comes from boot, after the release check.
        now: () => { if (++clockReads === 2) abort.abort('SIGTERM'); return at },
        checkRelease: async () => {
          checks.push(1)
          if (interruptCheck) abort.abort('SIGTERM')
          return { ...found, release: async () => { released.push((await readdir(runs).catch(() => [])).length) } }
        },
      })
    }
    return { start, runs, released, checks }
  }

  it('records the note on the new run, and checks no release for a run it resumes', async () => {
    const s = await lane()
    await s.start({ note: 'Automatic release 0.1.0-rc.4 failed; using 0.1.0-rc.3: red stamp' })
    const [run] = await readdir(s.runs)
    const started = (await readFile(join(s.runs, run!, 'log.jsonl'), 'utf8')).split('\n').find(line => line.includes('"kind":"run.started"'))
    expect(started).toContain('"releaseNote":"Automatic release 0.1.0-rc.4 failed; using 0.1.0-rc.3: red stamp"')
    // The lock is let go only once the run is open.
    expect(s.released).toEqual([1])
    // The daemon stopped with the run still open: the next start resumes it on the engine it has.
    await s.start({ runtime: '/another/release' })
    expect(s.checks).toHaveLength(1)
    expect(await readdir(s.runs)).toEqual([run])
  })

  it('judges the window by when the start began, so a slow update costs no run, until the window closes', async () => {
    const s = await lane(), morning = (hour: number, minute: number) => new Date(2026, 11, 7, hour, minute).getTime()
    expect((await s.start({}, morning(6, 5))).stdout).toContain('fewer than 2 hours remain')
    expect((await s.start({}, morning(8, 1), morning(5, 55))).stdout).toContain('its window has not opened')
    expect(await readdir(s.runs).catch(() => [])).toEqual([])
    await s.start({}, morning(6, 5), morning(5, 55))
    expect(await readdir(s.runs)).toEqual(['2026-12-06-night'])
  })

  it('releases a completed check without opening a run after a signal', async () => {
    const s = await lane()
    const result = await s.start({ runtime: '/releases/new' }, NOW, NOW, true)
    expect(result).toMatchObject({ code: 3, stdout: expect.stringContaining('SIGTERM') })
    expect(await readdir(s.runs).catch(() => [])).toEqual([])
    expect(s.released).toEqual([0])
  })

  it('starts no run when it must hand over to another release', async () => {
    const s = await lane()
    const handover = await s.start({ runtime: '/releases/new', note: 'updated' }).catch((error: unknown) => error)
    expect(handover).toBeInstanceOf(ReleaseRestart)
    expect(handover).toMatchObject({ runtime: '/releases/new', note: 'updated' })
    expect(await readdir(s.runs).catch(() => [])).toEqual([])
    expect(s.released).toEqual([0])
  })
})
