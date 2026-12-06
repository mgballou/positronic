import { chmod, mkdtemp, readFile, readdir, writeFile, symlink, mkdir, rm } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, test } from 'vitest'
import { questions } from '../src/install-config.js'
import { disabledLabels, laneJobState, reconcileJobs } from '../src/scheduler.js'
import { jobDirectory, jobFiles } from '../src/scheduler-files.js'
import type { SchedulerPlatform } from '../src/scheduler-files.js'
import { laneWindow } from '../src/lane-window.js'
import { stableNode } from '../src/stable-node.js'

for (const platform of ['darwin', 'linux'] as const) {
  test(`${platform} holds before readiness, loads after answer and removes stale jobs`, async () => {
    const home = await mkdtemp(join(tmpdir(), 'positronic-jobs-'))
    try {
      const answers = ['nova', join(home, 'instance space'), 'codex', '', 'night@23:00-07:00']
      const config = await questions(async () => answers.shift()!, home)
      const calls: string[][] = []
      let ready = false
      const run = (program: string, args: string[]) => { calls.push([program, ...args]); return JSON.stringify({ result: { agent: { interactive_ready: ready, agent_status: 'idle' } } }) }
      expect(await reconcileJobs(config, home, platform, '/stable/node', '/installed/cli.mjs', run)).toContain('held')
      expect(calls.some(args => args.includes('bootstrap') || args.includes('enable'))).toBe(false)
      for (const file of await readdir(jobDirectory(home, platform))) expect(await readFile(join(jobDirectory(home, platform), file), 'utf8')).not.toContain('/Cellar/')
      ready = true
      expect(await reconcileJobs(config, home, platform, '/stable/node', '/installed/cli.mjs', run)).toContain('loaded')
      expect(calls.some(args => args.includes('bootstrap') || args.includes('enable'))).toBe(true)
      const previousName = config.name
      const oldJobs = jobFiles(config, config.lanes[0]!, '/stable/node', '/installed/cli.mjs', platform)
      for (const [file, body] of Object.entries(oldJobs)) await writeFile(join(jobDirectory(home, platform), file), body)
      const unrelatedJobs = jobFiles({ ...config, name: 'other', folder: `${config.folder}-other` }, config.lanes[0]!, '/stable/node', '/installed/cli.mjs', platform)
      for (const [file, body] of Object.entries(unrelatedJobs)) await writeFile(join(jobDirectory(home, platform), file), body)
      config.name = 'renamed'
      await reconcileJobs(config, home, platform, '/stable/node', '/installed/cli.mjs', run)
      const expected = [...Object.keys(jobFiles(config, config.lanes[0]!, '/stable/node', '/installed/cli.mjs', platform)), ...Object.keys(unrelatedJobs)].sort()
      expect((await readdir(jobDirectory(home, platform))).sort()).toEqual(expected)
      expect(calls.some(args => args.includes(previousName))).toBe(true)
      for (const file of Object.keys(unrelatedJobs)) await rm(join(jobDirectory(home, platform), file), { force: true })
      config.lanes = []
      await reconcileJobs(config, home, platform, '/stable/node', '/installed/cli.mjs', run)
      expect(await readdir(jobDirectory(home, platform))).toEqual([])
    } finally { await rm(home, { recursive: true, force: true }) }
  })
}

test('missed starts run at exactly 2 hours, skip below, and use the earlier until or next start', () => {
  const night = { name: 'night', at: '23:00', until: '08:00', on: true }
  const morning = { name: 'morning', at: '07:00', until: '10:00', on: true }
  expect(laneWindow(night, [night, morning], new Date(2026, 9, 10, 5, 0)).run).toBe(true)
  expect(laneWindow(night, [night, morning], new Date(2026, 9, 10, 5, 1)).run).toBe(false)
  expect(laneWindow(night, [night], new Date(2026, 9, 10, 6, 0)).run).toBe(true)
  expect(laneWindow(night, [night], new Date(2026, 9, 10, 6, 1)).run).toBe(false)
  expect(laneWindow({ ...night, on: false }, [night], new Date(2026, 9, 10, 1, 0)).run).toBe(false)
})

test('scheduler keeps the stable symlink instead of resolving it to Homebrew Cellar', async () => {
  const home = await mkdtemp(join(tmpdir(), 'positronic-node-'))
  try {
    await mkdir(join(home, 'Cellar/node'), { recursive: true })
    await mkdir(join(home, 'bin'))
    const executable = join(home, 'Cellar/node/node')
    await writeFile(executable, '')
    await symlink(executable, join(home, 'bin/node'))
    expect(await stableNode(executable, { PATH: join(home, 'bin') })).toBe(join(home, 'bin/node'))
    await expect(stableNode(executable, {})).rejects.toThrow('No stable Node path')
  } finally { await rm(home, { recursive: true, force: true }) }
})

function collisionHarness(platform: SchedulerPlatform) {
  const legacyJobs = (config: Parameters<typeof jobFiles>[0], lane: Parameters<typeof jobFiles>[1]): Record<string, string> => Object.fromEntries(
    Object.entries(jobFiles(config, lane, '/stable/node', '/legacy/cli.mjs', platform)).map(([file, body]) => [file.replace('dev.positronic.nova.', 'dev.assistant-core.codex.'), body]))
  const setup = async (lanes: string) => {
    const home = await mkdtemp(join(tmpdir(), 'positronic-collision-'))
    const answers = ['nova', join(home, 'instance space'), 'codex', '', lanes]
    const config = await questions(async () => answers.shift()!, home)
    await mkdir(jobDirectory(home, platform), { recursive: true })
    return { home, config }
  }
  const probes = (calls: string[][], active: (args: string[]) => boolean) => (program: string, args: string[]): string => {
    calls.push([program, ...args])
    if (args.some(arg => arg.includes('dev.assistant-core.')) && !args.includes('stop') && !args.includes('disable') && !active(args)) throw Object.assign(new Error('inactive'), { status: platform === 'darwin' ? 113 : args.includes('is-enabled') ? 1 : 3, stderr: platform === 'darwin' ? 'Could not find service' : 'Unit not loaded' })
    return JSON.stringify({ result: { agent: { interactive_ready: true, agent_status: 'idle' } } })
  }
  const mutates = (calls: string[][]): boolean => calls.some(args => ['bootstrap', 'enable', 'stop', 'disable', 'bootout', 'daemon-reload'].some(word => args.includes(word)))
  return { legacyJobs, setup, probes, mutates }
}

for (const platform of ['darwin', 'linux'] as const) {
  const { legacyJobs, setup, probes, mutates } = collisionHarness(platform)
  describe(`host scheduler collision refusal on ${platform}`, () => {
    test('POS-host-scheduler: refuses to enable a lane while the legacy job for that lane and folder is active, and changes nothing', async () => {
      const { home, config } = await setup('night@23:00-07:00')
      try {
        const legacy = legacyJobs(config, config.lanes[0]!)
        for (const [file, body] of Object.entries(legacy)) await writeFile(join(jobDirectory(home, platform), file), body)
        const before = (await readdir(jobDirectory(home, platform))).sort()
        const calls: string[][] = []
        await expect(reconcileJobs(config, home, platform, '/stable/node', '/installed/cli.mjs', probes(calls, () => true)))
          .rejects.toThrow(/dev\.assistant-core\.codex\.night.*fix: /s)
        expect((await readdir(jobDirectory(home, platform))).sort()).toEqual(before)
        expect(mutates(calls)).toBe(false)
      } finally { await rm(home, { recursive: true, force: true }) }
    })

    test('POS-host-scheduler: a lane name containing "bus" does not turn a stopped legacy job into a failure', async () => {
      const { home, config } = await setup('business@23:00-07:00')
      try {
        for (const [file, body] of Object.entries(legacyJobs(config, config.lanes[0]!))) await writeFile(join(jobDirectory(home, platform), file), body)
        const run = (program: string, args: string[]): string => {
          if (args.some(arg => arg.includes('dev.assistant-core.')) && (args.includes('print') || args.includes('is-active') || args.includes('is-enabled'))) throw Object.assign(new Error('inactive'), { status: platform === 'darwin' ? 113 : args.includes('is-enabled') ? 1 : 3, stderr: `Could not find service "dev.assistant-core.codex.business" in domain for port` })
          return JSON.stringify({ result: { agent: { interactive_ready: true, agent_status: 'idle' } } })
        }
        expect(await reconcileJobs(config, home, platform, '/stable/node', '/installed/cli.mjs', run)).toBe('Lane jobs loaded.\n')
      } finally { await rm(home, { recursive: true, force: true }) }
    })

    test('POS-host-scheduler: loads the lane when the legacy job is installed but not active', async () => {
      const { home, config } = await setup('night@23:00-07:00')
      try {
        for (const [file, body] of Object.entries(legacyJobs(config, config.lanes[0]!))) await writeFile(join(jobDirectory(home, platform), file), body)
        const calls: string[][] = []
        expect(await reconcileJobs(config, home, platform, '/stable/node', '/installed/cli.mjs', probes(calls, () => false))).toBe('Lane jobs loaded.\n')
        expect(mutates(calls)).toBe(true)
      } finally { await rm(home, { recursive: true, force: true }) }
    })

    test('POS-host-scheduler: an active legacy job for a lane that is off or in another folder does not refuse the enabled lane', async () => {
      const { home, config } = await setup('night@23:00-07:00,morning@07:00-10:00')
      try {
        const [night, morning] = config.lanes
        const otherLane = legacyJobs(config, night!)
        const otherFolder = legacyJobs({ ...config, folder: `${config.folder}-other` }, morning!)
        for (const [file, body] of Object.entries(otherFolder)) await writeFile(join(jobDirectory(home, platform), file), body)
        config.lanes = [morning!]
        for (const [file, body] of Object.entries(otherLane)) await writeFile(join(jobDirectory(home, platform), file), body)
        const calls: string[][] = []
        expect(await reconcileJobs(config, home, platform, '/stable/node', '/installed/cli.mjs', probes(calls, () => true))).toBe('Lane jobs loaded.\n')
        expect(calls.some(args => args.some(arg => arg.includes('dev.assistant-core.codex.morning')) || args.includes('is-active') || args.includes('is-enabled'))).toBe(false)
      } finally { await rm(home, { recursive: true, force: true }) }
    })

  })

  describe(`host scheduler non-collision path on ${platform}`, () => {
    test('POS-host-scheduler: turning a lane off removes its Positronic jobs without probing legacy jobs', async () => {
      const { home, config } = await setup('night@23:00-07:00')
      try {
        for (const [file, body] of Object.entries(legacyJobs(config, config.lanes[0]!))) await writeFile(join(jobDirectory(home, platform), file), body)
        for (const [file, body] of Object.entries(jobFiles(config, config.lanes[0]!, '/stable/node', '/installed/cli.mjs', platform))) await writeFile(join(jobDirectory(home, platform), file), body)
        config.lanes[0]!.on = false
        const calls: string[][] = []
        expect(await reconcileJobs(config, home, platform, '/stable/node', '/installed/cli.mjs', probes(calls, () => true))).toBe('No lane jobs.\n')
        expect((await readdir(jobDirectory(home, platform))).some(file => file.startsWith('dev.positronic.'))).toBe(false)
        expect(calls.some(args => args.includes('is-active') || args.includes('is-enabled'))).toBe(false)
      } finally { await rm(home, { recursive: true, force: true }) }
    })

    if (platform === 'linux') test('POS-host-scheduler: refuses when the legacy timer is stopped but still enabled', async () => {
      const { home, config } = await setup('night@23:00-07:00')
      try {
        for (const [file, body] of Object.entries(legacyJobs(config, config.lanes[0]!))) await writeFile(join(jobDirectory(home, platform), file), body)
        const calls: string[][] = []
        await expect(reconcileJobs(config, home, platform, '/stable/node', '/installed/cli.mjs', probes(calls, args => args.includes('is-enabled')))).rejects.toThrow(/Scheduler collision/)
        expect(calls.some(args => args.includes('is-enabled'))).toBe(true)
        expect(mutates(calls)).toBe(false)
      } finally { await rm(home, { recursive: true, force: true }) }
    })

    test('POS-host-scheduler: a probe failing with an unlisted status and no bus message still propagates', async () => {
      const { home, config } = await setup('night@23:00-07:00')
      try {
        for (const [file, body] of Object.entries(legacyJobs(config, config.lanes[0]!))) await writeFile(join(jobDirectory(home, platform), file), body)
        const calls: string[][] = []
        const run = (program: string, args: string[]): string => { calls.push([program, ...args]); throw Object.assign(new Error('denied'), { status: 1, stderr: platform === 'darwin' ? 'Bootstrap failed: domain does not exist' : 'Access denied' }) }
        await expect(reconcileJobs(config, home, platform, '/stable/node', '/installed/cli.mjs', run)).rejects.toThrow(/denied/)
        expect(mutates(calls)).toBe(false)
      } finally { await rm(home, { recursive: true, force: true }) }
    })

    test('POS-host-scheduler: an unreachable service manager is a failure, not an inactive legacy job', async () => {
      const { home, config } = await setup('night@23:00-07:00')
      try {
        for (const [file, body] of Object.entries(legacyJobs(config, config.lanes[0]!))) await writeFile(join(jobDirectory(home, platform), file), body)
        const before = (await readdir(jobDirectory(home, platform))).sort()
        const calls: string[][] = []
        const run = (program: string, args: string[]): string => { calls.push([program, ...args]); throw Object.assign(new Error('bus'), { status: 1, stderr: 'Failed to connect to user scope bus via local transport: No such file or directory' }) }
        await expect(reconcileJobs(config, home, platform, '/stable/node', '/installed/cli.mjs', run)).rejects.toThrow(/bus/)
        expect((await readdir(jobDirectory(home, platform))).sort()).toEqual(before)
        expect(mutates(calls)).toBe(false)
      } finally { await rm(home, { recursive: true, force: true }) }
    })
  })
}

test('POS-host-scheduler: the real schedule command refuses while the legacy instance job is active, then loads once it stops', async () => {
  const platform = process.platform === 'darwin' ? 'darwin' : 'linux'
  const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
  const home = await mkdtemp(join(tmpdir(), 'positronic-collision-cli-'))
  const tools = join(home, 'tools')
  const log = join(home, 'tool-calls.log')
  try {
    await mkdir(tools, { recursive: true })
    const answers = ['nova', join(home, 'instance'), 'codex', '', 'night@23:00-07:00']
    const config = await questions(async () => answers.shift()!, home)
    config.runtime = join(home, 'positronic.mjs')
    await mkdir(config.folder, { recursive: true })
    await writeFile(join(config.folder, 'positronic.config.json'), `${JSON.stringify(config, null, 2)}\n`)
    const stub = async (name: string, body: string) => { await writeFile(join(tools, name), `#!/bin/sh\nprintf '${name} %s\\n' "$*" >> "$POSITRONIC_STUB_LOG"\n${body}\n`); await chmod(join(tools, name), 0o755) }
    const legacyAnswer = (inactive: string) => `case " $* " in *" is-enabled "*) inactive=1 ;; *" print "*) inactive=113 ;; *) inactive=3 ;; esac; case " $* " in *"dev.assistant-core."*) [ "$POSITRONIC_LEGACY_ACTIVE" = true ] || { echo "${inactive}" >&2; exit $inactive; } ;; esac; exit 0`
    await stub('herdr', `case " $* " in *" agent get "*) echo '{"result":{"agent":{"interactive_ready":true,"agent_status":"idle"}}}' ;; *) echo '{"result":{}}' ;; esac`)
    await stub('launchctl', legacyAnswer('Could not find service'))
    await stub('systemctl', legacyAnswer('Unit not loaded'))
    await stub('loginctl', 'exit 0')
    await symlink(process.execPath, join(tools, 'node'))
    await mkdir(jobDirectory(home, platform), { recursive: true })
    for (const [file, body] of Object.entries(jobFiles(config, config.lanes[0]!, '/stable/node', '/legacy/cli.mjs', platform))) await writeFile(join(jobDirectory(home, platform), file.replace('dev.positronic.nova.', 'dev.assistant-core.codex.')), body)
    const invoke = (legacyActive: boolean, ...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', join(repo, 'apps/cli/src/bin.ts'), ...(args.length ? args : ['schedule']), '--folder', config.folder], {
      cwd: repo, encoding: 'utf8', timeout: 30_000,
      env: { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, 'xdg/config'), XDG_DATA_HOME: join(home, 'xdg/data'), XDG_STATE_HOME: join(home, 'xdg/state'), PATH: `${tools}:${process.env.PATH ?? ''}`, POSITRONIC_STUB_LOG: log, POSITRONIC_LEGACY_ACTIVE: String(legacyActive) },
    })
    const loaded = async () => (await readFile(log, 'utf8').catch(() => '')).split('\n').some(line => line.startsWith('launchctl bootstrap') || line.startsWith('systemctl --user enable --now'))

    const refused = invoke(true)
    expect(refused.status).not.toBe(0)
    expect(refused.stderr).toContain('Scheduler collision')
    expect(refused.stderr).toContain('dev.assistant-core.codex.night')
    expect(await loaded()).toBe(false)
    expect((await readdir(jobDirectory(home, platform))).some(file => file.startsWith('dev.positronic.nova.'))).toBe(false)

    const allowed = invoke(false)
    expect(allowed.status, allowed.stderr).toBe(0)
    expect(allowed.stdout).toContain('Lane jobs loaded')
    expect(await loaded()).toBe(true)

    // `lane on` must not leave the lane saved as on when the guard refuses it.
    config.lanes[0]!.on = false
    await writeFile(join(config.folder, 'positronic.config.json'), `${JSON.stringify(config, null, 2)}\n`)
    for (const [file, body] of Object.entries(jobFiles(config, config.lanes[0]!, '/stable/node', '/legacy/cli.mjs', platform))) await writeFile(join(jobDirectory(home, platform), file.replace('dev.positronic.nova.', 'dev.assistant-core.codex.')), body)
    // Stage while the legacy job is inactive, so the comparison matches; then it turns active.
    const staged = invoke(false, 'schedule', 'stage')
    expect(staged.status, staged.stderr + staged.stdout).toBe(0)
    const laneOn = invoke(true, 'lane', 'on', 'night')
    expect(laneOn.status).not.toBe(0)
    expect(laneOn.stderr).toContain('Scheduler collision')
    expect(JSON.parse(await readFile(join(config.folder, 'positronic.config.json'), 'utf8')).lanes[0].on).toBe(false)
    // The fence refuses before `lane on` writes anything, so there may be no capabilities file; it must never say the lane is on.
    expect(await readFile(join(config.folder, 'CAPABILITIES.md'), 'utf8').catch(() => '')).not.toContain('night on')
  } finally { await rm(home, { recursive: true, force: true }) }
}, 60_000)

describe('laneJobState tells a disabled job from one nobody loaded', () => {
  type Job = { disabled: boolean; loaded: boolean }
  const fail = (status: number, stdout = '') => Object.assign(new Error(`exit ${status}`), { status, stdout, stderr: '' })
  // A stub launchd or systemd user manager holding one job.
  const stub = (platform: SchedulerPlatform, label: string, job: Job) => (program: string, args: string[]): string => {
    if (platform === 'darwin' && program === 'launchctl' && args[0] === 'print-disabled') return `disabled services = {\n\t"${label}" => ${job.disabled ? 'disabled' : 'enabled'}\n\t"com.other" => disabled\n}\n`
    if (platform === 'darwin' && program === 'launchctl' && args[0] === 'print' && args[1] === `gui/501/${label}`) { if (job.loaded) return 'state = waiting'; throw fail(113) }
    if (platform === 'linux' && program === 'systemctl' && args[1] === 'is-enabled' && args[2] === `${label}.timer`) { if (job.disabled) throw fail(1, 'disabled\n'); return 'enabled\n' }
    if (platform === 'linux' && program === 'systemctl' && args[1] === 'is-active' && args[2] === `${label}.timer`) { if (job.loaded) return 'active\n'; throw fail(3, 'inactive\n') }
    throw new Error(`unexpected ${program} ${args.join(' ')}`)
  }

  for (const platform of ['darwin', 'linux'] as const) {
    test(`${platform}: disabled is asked before loaded`, async () => {
      const home = await mkdtemp(join(tmpdir(), 'positronic-lane-state-'))
      try {
        const answers = ['nova', join(home, 'instance'), 'codex', '', 'night@23:00-07:00']
        const config = await questions(async () => answers.shift()!, home)
        const lane = config.lanes[0]!
        const label = Object.keys(jobFiles(config, lane, '/node', '/cli', platform))[0]!.replace(/\.(plist|service|timer)$/, '')
        const state = (job: Job) => laneJobState(config, lane, platform, stub(platform, label, job), '501')
        expect(state({ disabled: true, loaded: true })).toBe('disabled')
        expect(state({ disabled: true, loaded: false })).toBe('disabled')
        expect(state({ disabled: false, loaded: false })).toBe('not loaded')
        expect(state({ disabled: false, loaded: true })).toBe('loaded')
      } finally { await rm(home, { recursive: true, force: true }) }
    })
  }

  test('linux: a refusal other than disabled or not loaded propagates', async () => {
    const home = await mkdtemp(join(tmpdir(), 'positronic-lane-state-bus-'))
    try {
      const answers = ['nova', join(home, 'instance'), 'codex', '', 'night@23:00-07:00']
      const config = await questions(async () => answers.shift()!, home)
      const run = (): string => { throw Object.assign(new Error('bus'), { status: 1, stderr: 'Failed to connect to user scope bus via local transport' }) }
      expect(() => laneJobState(config, config.lanes[0]!, 'linux', run, '501')).toThrow('bus')
    } finally { await rm(home, { recursive: true, force: true }) }
  })

  test('disabledLabels reads both the old and the new print-disabled spelling', () => {
    expect(disabledLabels('disabled services = {\n\t"a.one" => disabled\n\t"a.two" => enabled\n\t"a.three" => true\n\t"a.four" => false\n}\n')).toEqual(['a.one', 'a.three'])
  })
})
