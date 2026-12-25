import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import { doctor } from '../src/doctor.js'
import { doctorLaneState } from '../src/doctor-lane-state.js'
import { init } from '../src/install.js'
import { questions, readConfig } from '../src/install-config.js'
import type { InstallConfig } from '../src/install-config.js'
import type { Command } from '../src/command.js'
import { writeCapabilities } from '../src/capabilities.js'
import { jobDirectory, jobFiles, jobPrefix } from '../src/scheduler-files.js'
import type { SchedulerPlatform } from '../src/scheduler-files.js'
import { installFixture } from './install-fixture.js'

const fail = (status: number, stdout = '', stderr = '') => Object.assign(new Error(`exit ${status}`), { status, stdout, stderr })

/** How a stub user manager answers `is-enabled` for the lane's timer. */
type Enabled = 'enabled' | 'disabled' | 'not-found' | 'missing (old systemd)'
type Job = { enabled: Enabled; active: boolean; paneAnswers: boolean }

// A stub systemd or launchd holding one lane job, and a herdr whose run pane answers or not.
const stub = (platform: SchedulerPlatform, label: string, job: Job): Command => (program, args) => {
  if (program === 'herdr') {
    const name = args.at(-1) ?? ''
    return JSON.stringify({ result: { agent: { name, agent: 'claude', interactive_ready: job.paneAnswers, agent_status: 'idle' } } })
  }
  if (platform === 'linux' && program === 'systemctl' && args[1] === 'is-enabled' && args[2] === `${label}.timer`) {
    if (job.enabled === 'enabled') return 'enabled\n'
    if (job.enabled === 'disabled') throw fail(1, 'disabled\n')
    if (job.enabled === 'not-found') throw fail(4, 'not-found\n')
    throw fail(1, '', `Failed to get unit file state for ${label}.timer: No such file or directory\n`)
  }
  if (platform === 'linux' && program === 'systemctl' && args[1] === 'is-active' && args[2] === `${label}.timer`) { if (job.active) return 'active\n'; throw fail(3, 'inactive\n') }
  // launchd: Positronic holds a job by booting it out, so a held job is simply not loaded.
  if (platform === 'darwin' && program === 'launchctl' && args[0] === 'print-disabled') return `disabled services = {\n\t"${label}" => ${job.enabled === 'disabled' ? 'disabled' : 'enabled'}\n}\n`
  if (platform === 'darwin' && program === 'launchctl' && args[0] === 'print') { if (job.active) return 'state = waiting'; throw fail(113) }
  throw new Error(`unexpected ${program} ${args.join(' ')}`)
}

async function laneConfig(root: string): Promise<InstallConfig> {
  const answers = ['nova', join(root, 'instance'), 'codex', '', 'night@23:00-07:00']
  return { ...await questions(async () => answers.shift()!, root), runtime: join(root, 'bin/positronic.mjs') }
}

const schedule = (config: InstallConfig) => `'${config.runtime}' schedule --folder '${config.folder}'`
const held = (config: InstallConfig) => `start the run pane and wait for it to answer, then ${schedule(config)}`

describe('on systemd, doctor tells a held, a disabled and an unloaded lane apart', () => {
  test('linux: a timer Positronic disabled while the run pane is silent reads as held, with the run pane as its fix', async () => {
    const root = await mkdtemp(join(tmpdir(), 'positronic-lane-held-'))
    try {
      const config = await laneConfig(root)
      const label = `${jobPrefix(config)}night`
      const state = doctorLaneState(config, config.lanes[0]!, 'linux', stub('linux', label, { enabled: 'disabled', active: false, paneAnswers: false }), '501')
      expect(state).toEqual({ loaded: false, problem: 'held: Positronic disabled this timer until the run pane answers, so this lane will not fire', fix: held(config) })
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  test('linux: a timer systemd cannot find reads as not loaded, never as disabled, on old and new systemd', async () => {
    const root = await mkdtemp(join(tmpdir(), 'positronic-lane-missing-'))
    try {
      const config = await laneConfig(root)
      const label = `${jobPrefix(config)}night`
      for (const enabled of ['not-found', 'missing (old systemd)'] as const) {
        const state = doctorLaneState(config, config.lanes[0]!, 'linux', stub('linux', label, { enabled, active: false, paneAnswers: true }), '501')
        expect(state).toEqual({ loaded: false, problem: `not loaded: systemd finds no unit ${label}.timer, so this lane will not fire`, fix: `systemctl --user daemon-reload, then ${schedule(config)}` })
      }
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  test('linux: the default states keep their words: disabled with an answering pane, enabled but stopped, and loaded', async () => {
    const root = await mkdtemp(join(tmpdir(), 'positronic-lane-default-'))
    try {
      const config = await laneConfig(root)
      const lane = config.lanes[0]!
      const label = `${jobPrefix(config)}night`
      const state = (job: Job) => doctorLaneState(config, lane, 'linux', stub('linux', label, job), '501')
      expect(state({ enabled: 'disabled', active: true, paneAnswers: true })).toEqual({ loaded: false, problem: 'disabled', fix: `${schedule(config)} once the run pane answers, or systemctl --user enable --now ${label}.timer` })
      expect(state({ enabled: 'enabled', active: false, paneAnswers: true })).toEqual({ loaded: false, problem: 'not loaded', fix: held(config) })
      expect(state({ enabled: 'enabled', active: true, paneAnswers: false })).toEqual({ loaded: true, problem: 'loaded', fix: held(config) })
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  test('darwin: launchd states are read as before', async () => {
    const root = await mkdtemp(join(tmpdir(), 'positronic-lane-darwin-'))
    try {
      const config = await laneConfig(root)
      const label = `${jobPrefix(config)}night`
      const state = (job: Job) => doctorLaneState(config, config.lanes[0]!, 'darwin', stub('darwin', label, job), '501')
      expect(state({ enabled: 'disabled', active: true, paneAnswers: true })).toEqual({ loaded: false, problem: 'disabled', fix: `launchctl enable gui/501/${label}, then ${schedule(config)} once the run pane answers` })
      expect(state({ enabled: 'enabled', active: false, paneAnswers: false })).toEqual({ loaded: false, problem: 'not loaded', fix: held(config) })
      expect(state({ enabled: 'enabled', active: true, paneAnswers: true })).toEqual({ loaded: true, problem: 'loaded', fix: held(config) })
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  test('linux: a user manager doctor cannot reach still propagates', async () => {
    const root = await mkdtemp(join(tmpdir(), 'positronic-lane-bus-'))
    try {
      const config = await laneConfig(root)
      const run: Command = () => { throw Object.assign(new Error('bus'), { status: 1, stderr: 'Failed to connect to user scope bus via local transport' }) }
      expect(() => doctorLaneState(config, config.lanes[0]!, 'linux', run, '501')).toThrow('bus')
    } finally { await rm(root, { recursive: true, force: true }) }
  })
})

test('doctor, on this platform, gives a lane held for a silent run pane the run pane as its fix', async () => {
  const fixture = await installFixture()
  await init([], fixture.ask(), fixture.home, fixture.run, fixture.pkg, '24.0.0', {})
  try {
    const configPath = join(fixture.folder, 'positronic.config.json')
    const config = JSON.parse(await readFile(configPath, 'utf8')) as InstallConfig
    config.lanes = [{ name: 'night', at: '23:00', until: '07:00', on: true }]
    await writeFile(configPath, JSON.stringify(config))
    await writeCapabilities(await readConfig(fixture.folder), fixture.home, {})
    const platform = process.platform === 'darwin' ? 'darwin' : 'linux'
    const directory = jobDirectory(fixture.home, platform)
    await mkdir(directory, { recursive: true })
    for (const [file, body] of Object.entries(jobFiles(config, config.lanes[0]!, '/stable/node', '/installed/cli.mjs', platform, '/usr/bin'))) await writeFile(join(directory, file), body)
    const label = `${jobPrefix(config)}night`
    // What `positronic schedule` leaves while the run pane is silent: a disabled timer on systemd, a booted-out job on launchd.
    const job = stub(platform, label, { enabled: platform === 'linux' ? 'disabled' : 'enabled', active: false, paneAnswers: false })
    const run: Command = (program, args, cwd) => ['systemctl', 'launchctl'].includes(program) && !args.includes('daemon-reload') ? job(program, args, cwd) : fixture.run(program, args, cwd)
    const runWithSilentPane: Command = (program, args, cwd) => program === 'herdr' && args.includes('get') && (args.at(-1) ?? '').endsWith('-runner') ? job(program, args, cwd) : run(program, args, cwd)
    const result = await doctor(fixture.folder, fixture.home, runWithSilentPane, fixture.pkg, {})
    const line = result.stdout.split('\n').find(text => text.startsWith('warn lane job night:'))
    expect(line).toBe(`warn lane job night: ${platform === 'linux' ? 'held: Positronic disabled this timer until the run pane answers, so this lane will not fire' : 'not loaded'}; fix: ${held(config)}`)
  } finally { await fixture.close() }
})
