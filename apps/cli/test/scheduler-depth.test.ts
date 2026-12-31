import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { execFile, spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, test, vi } from 'vitest'
import type { InstallConfig } from '../src/install-config.js'
import { questions, writeConfig } from '../src/install-config.js'
import { runnerReady, reconcileJobs } from '../src/scheduler.js'
import { jobDirectory, jobFiles, jobPrefix } from '../src/scheduler-files.js'
import { jobProgram, jobRuntime, jobVariable } from '../src/schedule-parse.js'
import { laneCommand, schedule, wake, wakeResult } from '../src/schedule-command.js'
import { laneWindow } from '../src/lane-window.js'
import { claimRun } from '../../daemon/src/claim.js'
import { defaultLocksRoot, machineLocks } from '@positronic/locks'
import { windowsMemoryProbe } from '../../daemon/src/windows-memory.js'

const stubs = vi.hoisted(() => ({ home: '', stableNode: vi.fn(), installedRuntime: vi.fn(), writeCapabilities: vi.fn(), command: vi.fn() }))

vi.mock('node:os', async importOriginal => ({ ...await importOriginal<typeof import('node:os')>(), homedir: () => stubs.home }))
vi.mock('../src/stable-node.js', () => ({ stableNode: stubs.stableNode }))
vi.mock('../src/installed-runtime.js', () => ({ installedRuntime: stubs.installedRuntime }))
vi.mock('../src/capabilities.js', () => ({ writeCapabilities: stubs.writeCapabilities }))
vi.mock('../src/command.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/command.js')>(), command: stubs.command,
}))

async function tempFolder(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'positronic-scheduler-depth-'))
}

async function configFor(folder: string, lanes = 'night@23:00-07:00'): Promise<InstallConfig> {
  const answers = ['test', folder, 'codex', '', lanes]
  return questions(async () => answers.shift()!, folder)
}

function directConfig(folder: string): InstallConfig {
  return {
    name: 'test', folder, session: 'test', chat: { harness: 'codex' }, tasks: { harnesses: ['codex'] }, lanes: [],
    recall: false, seeds: { rate: 1, ceiling: 1 },
    roots: { claude: '', cursor: '', copilot: '', codex: '', pi: '', opencode: '', agy: '' },
    scope: { repos: [folder], recall: join(folder, 'recall'), vault: join(folder, 'vault') },
  }
}

const readyReply = JSON.stringify({ result: { agent: { interactive_ready: true, agent_status: 'idle' } } })

test('scheduler file writers escape XML and systemd values while preserving launch details', () => {
  const config = directConfig('/tmp/a&b<"')
  const lane = { name: 'night', at: '23:07', until: '07:00', on: true }
  const darwin = jobFiles(config, lane, '/node&', '/cli<.mjs', 'darwin')
  const linux = jobFiles(config, lane, '/node\\bin', '/cli"%escape.mjs', 'linux', '/home/test tools/bin:/usr/bin')

  expect(jobPrefix(config)).toBe('dev.positronic.test.')
  expect(jobDirectory('/home/test', 'darwin')).toBe('/home/test/Library/LaunchAgents')
  expect(jobDirectory('/home/test', 'linux')).toBe('/home/test/.config/systemd/user')
  expect(Object.keys(darwin)).toEqual(['dev.positronic.test.night.plist'])
  expect(darwin['dev.positronic.test.night.plist']).toContain('<string>/tmp/a&amp;b&lt;&quot;</string>')
  expect(darwin['dev.positronic.test.night.plist']).toContain('<integer>23</integer><key>Minute</key><integer>7</integer>')
  expect(darwin['dev.positronic.test.night.plist']).toContain('<string>/node&amp;</string><string>/cli&lt;.mjs</string>')
  expect(darwin['dev.positronic.test.night.plist']).toContain('<key>RunAtLoad</key><true/>')
  expect(Object.keys(linux)).toEqual(['dev.positronic.test.night.service', 'dev.positronic.test.night.timer'])
  expect(linux['dev.positronic.test.night.service']).toContain('WorkingDirectory=/tmp/a&b<"')
  expect(linux['dev.positronic.test.night.service']).toContain('"/node\\\\bin"')
  expect(linux['dev.positronic.test.night.service']).toContain('"/cli\\"%%escape.mjs"')
  expect(linux['dev.positronic.test.night.service']).toContain('Environment="PATH=/home/test tools/bin:/usr/bin"')
  expect(linux['dev.positronic.test.night.service']).toContain('Type=oneshot')
  expect(linux['dev.positronic.test.night.timer']).toContain('OnCalendar=*-*-* 23:07:00\nAccuracySec=1s\nPersistent=true')
  expect(linux['dev.positronic.test.night.timer']).toContain('WantedBy=timers.target')
})

test('a launchd lane job carries the PATH it was built with, escaped, so its runners are found', () => {
  const lane = { name: 'night', at: '23:07', until: '07:00', on: true }
  const plist = jobFiles(directConfig('/tmp/nova'), lane, '/node', '/cli', 'darwin', '/home/test/.local/bin:/opt/a&b<c>/bin:/usr/bin')['dev.positronic.test.night.plist']!
  expect(plist).toContain('<key>EnvironmentVariables</key><dict><key>PATH</key><string>/home/test/.local/bin:/opt/a&amp;b&lt;c&gt;/bin:/usr/bin</string></dict>')
  expect(jobVariable('dev.positronic.test.night.plist', plist, 'PATH')).toBe('/home/test/.local/bin:/opt/a&b<c>/bin:/usr/bin')
  expect(jobProgram('dev.positronic.test.night.plist', plist)).toBe('/node')
  expect(jobRuntime('dev.positronic.test.night.plist', plist)).toBe('/cli')
  const service = jobFiles(directConfig('/tmp/nova'), lane, '/node bin/node', '/cli', 'linux', '/home/test tools 100%/bin:/usr/bin')['dev.positronic.test.night.service']!
  expect(jobVariable('dev.positronic.test.night.service', service, 'PATH')).toBe('/home/test tools 100%/bin:/usr/bin')
  expect(jobProgram('dev.positronic.test.night.service', service)).toBe('/node bin/node')
  expect(jobRuntime('dev.positronic.test.night.service', service)).toBe('/cli')
})

test('scheduling a darwin lane writes the scheduler PATH into the plist', async () => {
  const home = await tempFolder()
  try {
    const config = directConfig(join(home, 'instance'))
    config.lanes = [{ name: 'night', at: '23:00', until: '07:00', on: true }]
    const calls: string[][] = []
    const run = (program: string, args: string[]) => { calls.push([program, ...args]); return program === 'herdr' ? readyReply : '' }
    await reconcileJobs(config, home, 'darwin', '/stable/node', '/cli.mjs', run, '501', '/stable:/home/test/.local/bin')
    const plist = await readFile(join(jobDirectory(home, 'darwin'), 'dev.positronic.test.night.plist'), 'utf8')
    expect(jobVariable('dev.positronic.test.night.plist', plist, 'PATH')).toBe('/stable:/home/test/.local/bin')
  } finally { await rm(home, { recursive: true, force: true }) }
})

test('systemd quotes executable arguments and preserves literal working directory dollar signs', () => {
  const config = directConfig('/tmp/$state')
  const service = jobFiles(config, { name: 'night', at: '23:00', on: true }, '/node', '/cli', 'linux', '/home/test/bin')['dev.positronic.test.night.service']!
  expect(service).toContain('ExecStart="/node" "/cli" "schedule" "run" "--folder" "/tmp/$$state" "--lane" "night"')
  expect(service).toContain('WorkingDirectory=/tmp/$state')
})

test('generated Linux units pass systemd-analyze verify when available', async () => {
  const analyzer = spawnSync('systemd-analyze', ['--version'], { encoding: 'utf8' })
  if (analyzer.error && 'code' in analyzer.error && analyzer.error.code === 'ENOENT') return
  expect(analyzer.status, analyzer.stderr).toBe(0)

  const home = await tempFolder()
  const folder = join(home, 'instance with spaces')
  const binaryDirectory = join(home, 'tools with spaces')
  const node = join(binaryDirectory, 'node executable')
  const cli = join(binaryDirectory, 'positronic cli.mjs')
  await mkdir(folder, { recursive: true })
  await mkdir(binaryDirectory, { recursive: true })
  await writeFile(node, '#!/bin/sh\nexit 0\n')
  await writeFile(cli, '#!/bin/sh\nexit 0\n')
  await chmod(node, 0o755)
  await chmod(cli, 0o755)
  const servicePath = `${binaryDirectory}:${join(home, 'user tools 100%')}`
  const files = jobFiles(directConfig(folder), { name: 'night', at: '23:07', until: '07:00', on: true }, node, cli, 'linux', servicePath)
  const serviceName = 'dev.positronic.test.night.service'
  const environmentPath = join(home, 'home with $state spaces 100%').replaceAll('%', '%%')
  const service = files[serviceName]!
    .replace('[Service]\n', `[Service]\nEnvironment="HOME=${environmentPath}"\n`)
  expect(service).toContain(`Environment="PATH=${servicePath.replaceAll('%', '%%')}"`)
  try {
    for (const [name, contents] of Object.entries(files)) {
      await writeFile(join(home, name), name === serviceName ? service : contents)
    }
    // These are user units. Keep verification out of the system manager's runtime directory.
    const runtime = join(home, 'run')
    await mkdir(runtime, { mode: 0o700 })
    const result = spawnSync('systemd-analyze', ['--user', 'verify', serviceName, 'dev.positronic.test.night.timer'], {
      cwd: home, encoding: 'utf8', timeout: 30_000,
      env: { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_RUNTIME_DIR: runtime },
    })
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
  } finally { await rm(home, { recursive: true, force: true }) }
})

test('runner readiness accepts idle or done and safely refuses malformed, incomplete, or failed replies', () => {
  const config = { session: 'test', name: 'test' } as InstallConfig
  const reply = (value: unknown) => () => JSON.stringify(value)
  expect(runnerReady(config, reply({ result: { agent: { interactive_ready: true, agent_status: 'idle' } } }))).toBe(true)
  expect(runnerReady(config, reply({ result: { agent: { interactive_ready: true, agent_status: 'done' } } }))).toBe(true)
  for (const value of [
    { result: { agent: { interactive_ready: true, agent_status: 'running' } } },
    { result: { agent: { interactive_ready: false, agent_status: 'idle' } } },
    { result: { agent: { agent_status: 'idle' } } },
    {},
  ]) expect(runnerReady(config, reply(value))).toBe(false)
  expect(runnerReady(config, () => '{')).toBe(false)
  expect(runnerReady(config, () => { throw new Error('runner command failed') })).toBe(false)
})

test('reconcile removes only stale owned jobs, unloads retained jobs when readiness drops, and handles no lanes', async () => {
  const home = await tempFolder()
  try {
    const config = await configFor(join(home, 'instance'))
    const directory = jobDirectory(home, 'linux')
    const calls: string[][] = []
    let ready = true
    const run = (program: string, args: string[]) => {
      calls.push([program, ...args])
      if (program === 'herdr') return JSON.stringify({ result: { agent: { interactive_ready: ready, agent_status: 'done' } } })
      return ''
    }
    expect(await reconcileJobs(config, home, 'linux', '/stable/node', '/cli.mjs', run)).toBe('Lane jobs loaded.\n')
    expect(calls).toContainEqual(['systemctl', '--user', 'daemon-reload'])
    expect(calls).toContainEqual(['loginctl', 'enable-linger'])
    expect(calls).toContainEqual(['systemctl', '--user', 'enable', '--now', 'dev.positronic.test.night.timer'])

    // A lane job an earlier release wrote: reconcile owns only files that carry Positronic's description.
    await writeFile(join(directory, 'dev.positronic.test.old.timer'), '[Unit]\nDescription=Positronic test old\n')
    await writeFile(join(directory, 'dev.positronic.test.notes'), 'keep')
    await writeFile(join(directory, 'dev.positronic.other.night.timer'), 'other')
    calls.length = 0
    ready = false
    expect(await reconcileJobs(config, home, 'linux', '/stable/node', '/cli.mjs', run)).toContain('held')
    expect(calls).toContainEqual(['systemctl', '--user', 'disable', '--now', 'dev.positronic.test.night.timer'])
    expect(calls).toContainEqual(['systemctl', '--user', 'disable', '--now', 'dev.positronic.test.old.timer'])
    expect(calls).not.toContainEqual(['systemctl', '--user', 'enable', '--now', 'dev.positronic.test.night.timer'])
    expect(await readdir(directory)).toEqual(['dev.positronic.other.night.timer', 'dev.positronic.test.night.service', 'dev.positronic.test.night.timer', 'dev.positronic.test.notes'])

    config.lanes = []
    calls.length = 0
    expect(await reconcileJobs(config, home, 'linux', '/stable/node', '/cli.mjs', run)).toBe('No lane jobs.\n')
    expect(calls).toContainEqual(['systemctl', '--user', 'daemon-reload'])
    expect(await readdir(directory)).toEqual(['dev.positronic.other.night.timer', 'dev.positronic.test.notes'])
  } finally { await rm(home, { recursive: true, force: true }) }
})

test('reconcile suppresses missing launch agents but propagates other unload failures', async () => {
  const home = await tempFolder()
  try {
    const config = await configFor(join(home, 'instance'), 'none')
    const directory = jobDirectory(home, 'darwin')
    await mkdir(directory, { recursive: true })
    const stale = join(directory, 'dev.positronic.test.old.plist')
    await writeFile(stale, '<plist><dict><key>ProgramArguments</key><array><string>wake</string><string>--lane</string><string>old</string></array></dict></plist>\n')
    const missing = Object.assign(new Error('launchctl failed'), { stderr: 'Could not find service' })
    const missingRun = (program: string) => {
      if (program === 'herdr') return readyReply
      throw missing
    }
    expect(await reconcileJobs(config, home, 'darwin', '/node', '/cli', missingRun, '501')).toBe('No lane jobs.\n')
    expect(await readdir(directory)).toEqual([])

    await writeFile(stale, '<plist><dict><key>ProgramArguments</key><array><string>wake</string><string>--lane</string><string>old</string></array></dict></plist>\n')
    const denied = Object.assign(new Error('launchctl failed'), { stderr: 'permission denied' })
    const deniedRun = (program: string) => {
      if (program === 'herdr') return readyReply
      throw denied
    }
    await expect(reconcileJobs(config, home, 'darwin', '/node', '/cli', deniedRun, '501')).rejects.toBe(denied)
  } finally { await rm(home, { recursive: true, force: true }) }
})

test('schedule selects runtime paths, lane commands persist toggles, and wake reports its refusal and delivery paths', async () => {
  const home = await tempFolder()
  const folder = join(home, 'instance')
  stubs.home = home
  vi.stubEnv('XDG_STATE_HOME', join(home, 'xdg-state'))
  stubs.stableNode.mockReset().mockResolvedValue('/stable/node')
  stubs.installedRuntime.mockReset().mockResolvedValue('/installed/runtime.mjs')
  stubs.writeCapabilities.mockReset().mockResolvedValue(undefined)
  stubs.command.mockReset().mockReturnValue(readyReply)
  try {
    const config = await configFor(folder)
    await mkdir(folder, { recursive: true })
    await writeConfig(config)
    const calls: string[][] = []
    const run = (program: string, args: string[]) => {
      calls.push([program, ...args])
      return readyReply
    }

    const realProcess = globalThis.process
    const unsupportedProcess = Object.create(realProcess) as NodeJS.Process
    Object.defineProperty(unsupportedProcess, 'platform', { value: 'freebsd' })
    vi.stubGlobal('process', unsupportedProcess)
    try { await expect(schedule(config, home, run, '/release')).rejects.toThrow('Scheduler supports macOS and Linux') }
    finally { vi.stubGlobal('process', realProcess) }

    expect(await schedule(config, home, run, '/release')).toBe('Lane jobs loaded.\n')
    expect(stubs.installedRuntime).toHaveBeenCalledWith('/release', home, 'test')
    expect(stubs.stableNode).toHaveBeenCalledWith(process.execPath, process.env)
    const extension = process.platform === 'darwin' ? 'plist' : 'service'
    const service = join(jobDirectory(home, process.platform === 'darwin' ? 'darwin' : 'linux'), `dev.positronic.test.night.${extension}`)
    expect(await readFile(service, 'utf8')).toContain('/installed/runtime.mjs')
    if (process.platform === 'linux') expect(await readFile(service, 'utf8')).toContain(`Environment="PATH=/stable:/installed:${join(home, '.local', 'bin')}:`)
    if (process.platform === 'linux') expect(await readFile(service, 'utf8')).toContain(`${process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin'}"`)
    config.runtime = '/configured/runtime.mjs'
    expect(await schedule(config, home, run, '/release')).toBe('Lane jobs loaded.\n')
    expect(stubs.installedRuntime).toHaveBeenCalledTimes(1)
    expect(await readFile(service, 'utf8')).toContain('/configured/runtime.mjs')

    await expect(wake(folder, 'missing', run, new Date(2026, 9, 10, 23, 0))).rejects.toThrow(/^Unknown lane; fix: reconcile jobs with '.+' schedule --folder '.+'$/)
    const skippedCalls: string[][] = []
    const skippedRun = (program: string, args: string[]) => {
      skippedCalls.push([program, ...args])
      return readyReply
    }
    expect(await wake(folder, 'night', skippedRun, new Date(2026, 9, 11, 6, 0))).toBe('Lane skipped: fewer than 2 hours remain or lane is off.\n')
    expect(skippedCalls.filter(call => call[0] === 'herdr' && call[4] === 'prompt')).toEqual([])
    const notReadyCalls: string[][] = []
    const notReady = (program: string, args: string[]) => {
      notReadyCalls.push([program, ...args])
      if (program === 'herdr') return JSON.stringify({ result: { agent: { interactive_ready: false, agent_status: 'idle' } } })
      return ''
    }
    await expect(wake(folder, 'night', notReady, new Date(2026, 9, 11, 1, 0))).rejects.toThrow(/^Run pane has not answered; fix: start the run pane, then '.+' schedule --folder '.+'$/)
    expect(notReadyCalls.filter(call => call[0] === 'herdr' && call[4] === 'prompt')).toEqual([])
    const deliveryCalls: string[][] = []
    const deliveryRun = (program: string, args: string[]) => {
      deliveryCalls.push([program, ...args])
      return readyReply
    }
    expect(await wakeResult(folder, 'night', deliveryRun, new Date(2026, 9, 11, 1, 0), async () => 0n)).toMatchObject({ code: 1, stdout: expect.stringContaining('held') })
    expect(await wake(folder, 'night', deliveryRun, new Date(2026, 9, 11, 1, 0), async () => 2n ** 31n)).toBe('Lane night delivered.\n')
    expect(deliveryCalls.filter(call => call[0] === 'herdr' && call[4] === 'prompt')).toEqual([
      ['herdr', '--session', 'test', 'agent', 'prompt', 'test-runner', expect.stringContaining('Run lane night within its declared scope.')],
    ])
  } finally {
    vi.unstubAllEnvs()
    await rm(home, { recursive: true, force: true })
  }
})

test('lane commands persist toggles and require a matched stage when a legacy job exists', async () => {
  const home = await tempFolder()
  const folder = join(home, 'instance')
  stubs.home = home
  vi.stubEnv('XDG_STATE_HOME', join(home, 'xdg-state'))
  stubs.stableNode.mockReset().mockResolvedValue('/stable/node')
  stubs.installedRuntime.mockReset().mockResolvedValue('/installed/runtime.mjs')
  stubs.writeCapabilities.mockReset().mockResolvedValue(undefined)
  stubs.command.mockReset().mockReturnValue(readyReply)
  try {
    const config = await configFor(folder)
    await mkdir(folder, { recursive: true })
    await writeConfig(config)
    expect(await laneCommand(folder, 'off', 'night')).toBe('No lane jobs.\n')
    expect(stubs.writeCapabilities).toHaveBeenCalledWith(expect.objectContaining({ lanes: [expect.objectContaining({ name: 'night', on: false })] }), home, process.env)
    expect(JSON.parse(await readFile(join(folder, 'positronic.config.json'), 'utf8')).lanes[0].on).toBe(false)
    await expect(laneCommand(folder, 'on', 'absent')).rejects.toThrow('Name a configured lane and choose on, off or rollback')
    await expect(laneCommand(folder, 'maybe', 'night')).rejects.toThrow('Name a configured lane and choose on, off or rollback')
    // `lane on` needs a matched stage. Stage through the production command against a legacy job
    // that is not active, then retire the legacy job as the operator would before cutover.
    const platform = process.platform === 'darwin' ? 'darwin' : 'linux'
    const legacy = Object.entries(jobFiles(config, config.lanes[0]!, '/stable/node', '/legacy/cli.mjs', platform)).map(([file, body]) => [join(jobDirectory(home, platform), file.replace('dev.positronic.test.', 'dev.assistant-core.codex.')), body] as const)
    await mkdir(jobDirectory(home, platform), { recursive: true })
    for (const [file, body] of legacy) await writeFile(file, body)
    const inactive = (program: string, args: string[]) => { throw Object.assign(new Error('inactive'), { status: program === 'launchctl' ? 113 : args.includes('is-enabled') ? 1 : 3, stderr: 'not loaded' }) }
    await expect(laneCommand(folder, 'on', 'night')).rejects.toThrow('Schedule stage required: no staged schedule')
    expect(JSON.parse(await readFile(join(folder, 'positronic.config.json'), 'utf8')).lanes[0].on).toBe(false)
    const { scheduleStage } = await import('../src/schedule-command.js')
    expect((await scheduleStage(config, undefined, home, inactive, '/release')).code).toBe(0)
    for (const [file] of legacy) await rm(file)
    expect(await laneCommand(folder, 'on', 'night')).toBe('Lane jobs loaded.\n')
    expect(JSON.parse(await readFile(join(folder, 'positronic.config.json'), 'utf8')).lanes[0].on).toBe(true)
  } finally {
    vi.unstubAllEnvs()
    await rm(home, { recursive: true, force: true })
  }
})

test('lane off sees a daemon claim before its log exists and accepts force', async () => {
  const home = await tempFolder()
  const folder = join(home, 'instance')
  stubs.home = home
  vi.stubEnv('HOME', home)
  vi.stubEnv('XDG_STATE_HOME', join(home, 'xdg-state'))
  try {
    await mkdir(folder)
    const config = await configFor(folder)
    await writeConfig(config)
    const locks = machineLocks({ instance: config.name, root: defaultLocksRoot() })
    const claim = await claimRun(locks, config.name, 'night', 'booting-run')
    try {
      await expect(laneCommand(folder, 'off', 'night')).rejects.toThrow('live daemon')
      expect(await laneCommand(folder, 'off', 'night', stubs.command, true)).toBe('No lane jobs.\n')
    } finally { await claim.release() }
  } finally {
    vi.unstubAllEnvs()
    await rm(home, { recursive: true, force: true })
  }
})

test('lane off protects booting weekly occurrences and allows an idle weekly controller', async () => {
  const home = await tempFolder()
  const folder = join(home, 'instance')
  const state = join(home, 'xdg-state')
  stubs.home = home
  vi.stubEnv('HOME', home)
  vi.stubEnv('XDG_STATE_HOME', state)
  try {
    await mkdir(folder)
    const config = await configFor(folder)
    config.lanes[0]!.weekly = { template: join(home, 'template.json'), queue: join(home, 'queue.json') }
    await writeConfig(config)
    const scheduleDir = join(state, 'positronic', config.name, 'schedule', 'night')
    await mkdir(scheduleDir, { recursive: true })
    await writeFile(join(scheduleDir, 'state.json'), JSON.stringify({
      version: 1, rows: [], history: [],
      runs: [{
        occurrence: { key: 'window', title: 'Night', start: 1, end: 2, workTypes: [] },
        ended: false, closed: false, stopped: null, timers: { gpu: {} }, loaded: [], cleaned: [],
        notified: false, offloaded: false,
      }],
    }))
    const locks = machineLocks({ instance: config.name, root: defaultLocksRoot() })
    const controller = await claimRun(locks, config.name, 'night', 'weekly-controller-night')
    try {
      const occurrence = await claimRun(locks, config.name, 'night/window', 'weekly-night-window')
      try {
        await expect(laneCommand(folder, 'off', 'night')).rejects.toThrow('weekly-night-window is live')
      } finally { await occurrence.release() }
      expect(await laneCommand(folder, 'off', 'night')).toBe('No lane jobs.\n')
    } finally { await controller.release() }
  } finally {
    vi.unstubAllEnvs()
    await rm(home, { recursive: true, force: true })
  }
})

test('lane off refuses while a run on that lane is settling unless forced', async () => {
  const home = await tempFolder()
  const folder = join(home, 'instance')
  stubs.home = home
  vi.stubEnv('XDG_STATE_HOME', join(home, 'xdg-state'))
  try {
    const config = await configFor(folder)
    await mkdir(folder, { recursive: true })
    await writeConfig(config)
    const logDir = join(home, 'xdg-state/positronic/test/runs/run-settling')
    await mkdir(logDir, { recursive: true })
    await writeFile(join(logDir, 'log.jsonl'), [
      { id: '1', at: 1, kind: 'run.claimed', runId: 'run-settling', lane: 'night', title: 'Night' },
      { id: '2', at: 2, kind: 'phase.entered', phase: 'settling' },
    ].map((event) => JSON.stringify(event)).join('\n') + '\n')

    await expect(laneCommand(folder, 'off', 'night')).rejects.toThrow('run run-settling in settling')
    expect(await laneCommand(folder, 'off', 'night', stubs.command, true)).toBe('No lane jobs.\n')

    await writeConfig(config)
    const logPath = join(logDir, 'log.jsonl')
    await writeFile(logPath, (await readFile(logPath, 'utf8')).replace('"settling"', '"dispatching"'))
    expect(await laneCommand(folder, 'off', 'night', stubs.command)).toBe('No lane jobs.\n')
  } finally {
    vi.unstubAllEnvs()
    await rm(home, { recursive: true, force: true })
  }
})

test('lane on refuses a Positronic job pinned to another release before changing config or the unit', async () => {
  const home = await tempFolder()
  const folder = join(home, 'instance')
  stubs.home = home
  vi.stubEnv('XDG_STATE_HOME', join(home, 'xdg-state'))
  stubs.stableNode.mockReset().mockResolvedValue('/stable/node')
  stubs.installedRuntime.mockReset().mockResolvedValue('/installed/new/runtime.mjs')
  stubs.writeCapabilities.mockReset().mockResolvedValue(undefined)
  try {
    const config = await configFor(folder)
    config.runtime = '/installed/new/runtime.mjs'
    config.lanes[0]!.on = false
    await mkdir(folder, { recursive: true })
    await writeConfig(config)
    const platform = process.platform === 'darwin' ? 'darwin' : 'linux'
    const directory = jobDirectory(home, platform)
    await mkdir(directory, { recursive: true })
    const extension = platform === 'darwin' ? 'plist' : 'service'
    const service = jobFiles(config, config.lanes[0]!, '/stable/node', '/installed/old/runtime.mjs', platform)[`dev.positronic.test.night.${extension}`]!
    const path = join(directory, `dev.positronic.test.night.${extension}`)
    await writeFile(path, service)

    await expect(laneCommand(folder, 'on', 'night')).rejects.toThrow(/dev\.positronic\.test\.night\.(?:service|plist).*old\/runtime\.mjs.*new\/runtime\.mjs.*new\/runtime\.mjs' upgrade --folder '.+' --apply/)
    expect(JSON.parse(await readFile(join(folder, 'positronic.config.json'), 'utf8')).lanes[0].on).toBe(false)
    expect(await readFile(path, 'utf8')).toBe(service)
    expect(stubs.writeCapabilities).not.toHaveBeenCalled()
  } finally {
    vi.unstubAllEnvs()
    await rm(home, { recursive: true, force: true })
  }
})

test('a lane exactly at its scheduled start remains eligible even when less than two hours remain', () => {
  const lane = { name: 'night', at: '23:00', until: '23:30', on: true }
  expect(laneWindow(lane, [lane], new Date(2026, 9, 10, 23, 0)).run).toBe(true)
})

test('daily 11:00-07:00 lane restarts after the review window without a manual toggle', () => {
  const lane = { name: 'daily', at: '11:00', until: '07:00', on: true }
  expect(laneWindow(lane, [lane], new Date(2026, 10, 5, 11, 0)).run).toBe(true)
  expect(laneWindow(lane, [lane], new Date(2026, 10, 6, 6, 59)).run).toBe(false)
  expect(laneWindow(lane, [lane], new Date(2026, 10, 6, 7, 0)).run).toBe(false)
  expect(laneWindow(lane, [lane], new Date(2026, 10, 6, 10, 59)).run).toBe(false)
  expect(laneWindow(lane, [lane], new Date(2026, 10, 6, 11, 0)).run).toBe(true)
})

test.skipIf(process.platform !== 'linux')('unit PATH resolves local, npm global and pnpm tools even when the scheduling shell has only system directories', async () => {
  const home = await tempFolder()
  const folder = join(home, 'instance')
  stubs.home = home
  stubs.stableNode.mockReset().mockResolvedValue('/stable/node')
  stubs.installedRuntime.mockReset().mockResolvedValue('/installed/runtime.mjs')
  stubs.command.mockReset().mockReturnValue(readyReply)
  try {
    await mkdir(folder)
    const config = await configFor(folder)
    const local = join(home, '.local', 'bin')
    const npmGlobal = join(home, '.npm-global', 'bin')
    const xdg = join(home, 'xdg-data')
    const configured = join(home, 'custom pnpm')
    const cases = [
      { pnpm: undefined, data: undefined, expected: join(home, '.local', 'share', 'pnpm') },
      { pnpm: undefined, data: xdg, expected: join(xdg, 'pnpm') },
      { pnpm: configured, data: xdg, expected: configured },
    ]
    vi.stubEnv('PATH', '/usr/bin:/bin')
    for (const row of cases) {
      vi.stubEnv('PNPM_HOME', row.pnpm)
      vi.stubEnv('XDG_DATA_HOME', row.data)
      const tools = [[local, 'local-only-tool'], [npmGlobal, 'npm-global-tool'], [row.expected, 'pnpm-home-tool'], [join(row.expected, 'bin'), 'pnpm-bin-tool']] as const
      for (const [directory, name] of tools) {
        await mkdir(directory, { recursive: true })
        const executable = join(directory, name)
        await writeFile(executable, '#!/bin/sh\nprintf "%s" "$0"\n')
        await chmod(executable, 0o755)
      }
      expect(await schedule(config, home, () => readyReply, '/release')).toBe('Lane jobs loaded.\n')
      const unit = await readFile(join(jobDirectory(home, 'linux'), 'dev.positronic.test.night.service'), 'utf8')
      const path = /Environment="PATH=([^"\n]+)"/.exec(unit)?.[1]
      expect(path).toBeDefined()
      for (const [directory, name] of tools) {
        const result = spawnSync(name, [], { env: { PATH: path! }, encoding: 'utf8' })
        expect(result.status, result.error?.message ?? result.stderr).toBe(0)
        expect(result.stdout).toBe(join(directory, name))
      }
    }
  } finally {
    vi.unstubAllEnvs()
    await rm(home, { recursive: true, force: true })
  }
})

test.skipIf(process.platform !== 'linux')('generated weekly service resolves an absolute PowerShell outside PATH, then falls back to its own PATH', async () => {
  const home = await tempFolder(), folder = join(home, 'instance')
  stubs.home = home
  stubs.stableNode.mockReset().mockResolvedValue('/stable/node')
  stubs.installedRuntime.mockReset().mockResolvedValue('/installed/runtime.mjs')
  try {
    await mkdir(folder)
    const absolute = join(home, 'Windows mount', 'powershell.exe')
    const fallback = join(home, '.local', 'bin', 'powershell.exe')
    for (const [path, output] of [[absolute, '4000000'], [fallback, '2000000']] as const) {
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, `#!/bin/sh\nprintf '%s' '${output}'\n`)
      await chmod(path, 0o755)
    }
    vi.stubEnv('PATH', '/usr/bin:/bin')
    const config = await configFor(folder)
    config.lanes[0]!.weekly = { template: join(home, 'weekly.json'), queue: join(home, 'queue.json') }
    expect(await schedule(config, home, () => readyReply, '/release')).toBe('Lane jobs loaded.\n')
    const unit = await readFile(join(jobDirectory(home, 'linux'), 'dev.positronic.test.night.service'), 'utf8')
    expect(unit).toContain('"schedule" "run"')
    const path = /Environment="PATH=([^"\n]+)"/.exec(unit)?.[1]
    expect(path).toBeDefined()
    expect(path).not.toContain('/mnt/c')
    expect(path).not.toContain('Windows mount')
    const run = (argv: readonly string[]) => new Promise<string>((resolve, reject) => {
      execFile(argv[0]!, argv.slice(1), { env: { PATH: path! }, timeout: 2000 }, (error, stdout) => {
        if (error !== null) reject(error)
        else resolve(stdout)
      })
    })
    expect(await windowsMemoryProbe(absolute, run)).toBe('4000000')
    await rm(absolute)
    expect(await windowsMemoryProbe(absolute, run)).toBe('2000000')
  } finally {
    vi.unstubAllEnvs()
    await rm(home, { recursive: true, force: true })
  }
})
