import { execFile, spawn } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'
import { questions, writeConfig } from '../src/install-config.js'
import { weeklyStateFile, weeklyTemplateFile } from '../../../packages/runtime/src/weekly-files.js'
import { WeeklyScheduleSchema } from '../../../packages/records/src/index.js'

const runWindowMs = 20_000

const fakeTerminal = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2); args.splice(0, 2);
const log = process.env.FAKE_TERMINAL_LOG;
let records = []; try { records = JSON.parse(fs.readFileSync(log, 'utf8')); } catch {}
const reply = value => console.log(JSON.stringify({result:value}));
if (args[0] === 'workspace' && args[1] === 'create') {
 const name = args[args.indexOf('--label')+1];
 records.push({name,at:Date.now()});fs.writeFileSync(log,JSON.stringify(records));
 reply({root_pane:{pane_id:'pane-'+name},workspace:{workspace_id:'ws-'+name}});
} else if (args[0] === 'agent' && args[1] === 'list') reply({agents:records.map(r=>({name:r.name,pane_id:'pane-'+r.name}))});
else if (args[0] === 'pane' && args[1] === 'list') reply({panes:records.map(r=>({pane_id:'pane-'+r.name}))});
else if (args[0] === 'pane' && args[1] === 'read') reply({text:'Working on the assigned task.'});
else if (args[0] === 'agent' && args[1] === 'get') reply({agent:{agent_status:'working'}});
else reply({});
`

async function prepare(root: string) {
  const folder = join(root, 'instance'), home = join(root, 'home'), bin = join(root, 'bin')
  await Promise.all([mkdir(folder), mkdir(home), mkdir(bin)])
  // The fake terminal is an extensionless Node script with CommonJS `require`.
  // Keep it independent of the repository's package.json when TMPDIR is nested here.
  await writeFile(join(root, 'package.json'), '{"type":"commonjs"}\n')
  const answers = ['nova', folder, 'claude', '', 'daily@00:00-23:59']
  const config = await questions(async () => answers.shift()!, home)
  config.pools = { claude: { concurrency: 6 } }
  config.lanes[0]!.weekly = { template: join(root, 'weekly.json'), queue: join(root, 'queue.json') }
  await writeConfig(config)
  await writeFile(join(bin, 'herdr'), fakeTerminal); await chmod(join(bin, 'herdr'), 0o755)
  await writeFile(join(bin, 'powershell.exe'), `#!/bin/sh
printf '["-NoProfile","-Command","(Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory"]\\n' >> "$FAKE_WINDOWS_LOG"
sleep 1.5
printf '16777216\\n'
`)
  await chmod(join(bin, 'powershell.exe'), 0o755)
  const start = Math.ceil(Date.now() / 1000) * 1000 + 10_000
  const clock = (at: number) => new Date(at).toISOString().slice(11, 19)
  const day = new Date(start).getUTCDay()
  const secondDay = new Date(start + runWindowMs).getUTCDay()
  await weeklyTemplateFile.write(config.lanes[0]!.weekly!.template, WeeklyScheduleSchema.parse({
    version: 1, zone: 'UTC', workTypes: ['unity', 'code'], gpuProbe: [process.execPath, '-e', 'console.log("0, 0")'], offload: [process.execPath, '-e', 'process.exit(97)'],
    windowsMemoryExecutable: join(bin, 'powershell.exe'),
    gates: { memoryFreeGB: 0.001, diskFreeGB: 0.001, loadHigh: 100000, swapWindowMs: 100, swapPagesPerSecond: 1000000000 },
    runs: [
      { id: 'lab', title: 'Unity lab', days: [day], at: clock(start), until: clock(start + runWindowMs), workTypes: ['unity'] },
      { id: 'code', title: 'Code', days: [secondDay], at: clock(start + runWindowMs), until: clock(start + runWindowMs * 2), workTypes: ['code'] },
    ],
  }))
  for (const type of ['unity', 'code']) await mkdir(join(root, type))
  await writeFile(config.lanes[0]!.weekly!.queue, JSON.stringify({ rows: [...['unity', 'code'].map(type => ({
    id: `${type}-row`, workType: type, cwd: join(root, type), lock: null, budget: 1, minutes: 10, planMinutes: 0.01, // fits these windows of seconds
    brief: 'Entry point proof: fake terminal only.', agent: { kind: 'claude', pool: 'claude' },
  })), { id: 'malformed' }] }))
  return { config, folder, home, bin, start }
}

// The daemon's device reading (apps/daemon/src/device-health.ts) is /proc/meminfo and /proc/vmstat, so on macOS it
// reports 'device-reading-unavailable' and no row ever starts. The wall clock is not the cause; this proof is Linux/WSL only.
it.skipIf(process.platform !== 'linux').concurrent('uses the real CLI, files and wall-clock cutoffs to hand off two titled runs without real agents', async () => {
  const root = await mkdtemp(join(tmpdir(), 'positronic-weekly-entry-'))
  let child: ReturnType<typeof spawn> | undefined
  let output = ''
  try {
    const { folder, home, bin, start } = await prepare(root)
    const log = join(root, 'terminal.json'), state = join(root, 'state')
    await writeFile(log, '[]\n')
    child = spawn(process.execPath, ['--import', 'tsx', 'apps/cli/src/bin.ts', 'schedule', 'run', '--folder', folder, '--lane', 'daily'], {
      env: { ...process.env, HOME: home, XDG_CONFIG_HOME: join(root, 'config'), XDG_STATE_HOME: state, XDG_CACHE_HOME: join(root, 'cache'), PATH: `${bin}:${process.env.PATH}`, FAKE_TERMINAL_LOG: log,
        WSL_DISTRO_NAME: 'test-wsl', FAKE_WINDOWS_LOG: join(root, 'windows.jsonl') },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    child.stdout!.on('data', data => { output += String(data) }); child.stderr!.on('data', data => { output += String(data) })
    const path = join(state, 'positronic/nova/schedule/daily/state.json')
    let snapshot: Awaited<ReturnType<typeof weeklyStateFile.read>> = null
    while (Date.now() < start + runWindowMs * 2 + 10_000) {
      if (child.exitCode !== null) throw new Error(`Scheduler exited: ${output}`)
      snapshot = await weeklyStateFile.read(path)
      if (snapshot?.runs.length === 2 && snapshot.runs.every(run => run.ended)) break
      await delay(100)
    }
    expect(snapshot?.runs.map(run => [run.occurrence.title, run.ended])).toEqual([['Unity lab', true], ['Code', true]])
    const launchesText = await readFile(log, 'utf8').catch(() => undefined)
    if (launchesText === undefined) {
      const windowsLog = await readFile(join(root, 'windows.jsonl'), 'utf8').catch(() => '<missing>')
      const runDirectory = join(state, 'positronic', 'nova', 'runs')
      const runFiles = await readdir(runDirectory).catch(() => [])
      const runLogs = await Promise.all(runFiles.map(async file => [
        file,
        await readFile(join(runDirectory, file, 'log.jsonl'), 'utf8').catch(() => '<missing>'),
      ]))
      throw new Error(`Terminal log was not created. Scheduler output: ${output}; state: ${JSON.stringify(snapshot)}; Windows probe: ${windowsLog}; daemon logs: ${JSON.stringify(runLogs)}`)
    }
    const launches = JSON.parse(launchesText) as { name: string; at: number }[]
    expect(launches.map(row => row.name)).toEqual(['unity-row', 'code-row'])
    expect(launches[0]!.at).toBeGreaterThanOrEqual(start)
    expect(launches[0]!.at).toBeLessThan(start + runWindowMs)
    expect(launches[1]!.at).toBeGreaterThanOrEqual(start + runWindowMs)
    expect(launches[1]!.at).toBeLessThan(start + runWindowMs * 2)
    expect((await readFile(join(root, 'windows.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))).toEqual([
      ['-NoProfile', '-Command', '(Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory'],
    ])
    expect(snapshot?.history.some(event => event.reason === 'windows-memory-unavailable')).toBe(true)
    expect(snapshot?.refusals).toHaveLength(1)
    expect(snapshot?.refusals[0]?.notified).toBe(true)
    const alertId = snapshot?.refusals[0]?.alertId
    expect(alertId).toBeDefined()
    const pending = join(state, 'positronic', 'nova', 'chat-reports', 'waiting', `${alertId}.json`)
    expect(await readFile(pending, 'utf8')).toContain('Planner rejected')
    expect(snapshot?.history.filter(event => event.action === 'rejected')).toHaveLength(1)
    console.log(`Real CLI wall-clock proof: ${launches.map(row => `${row.name} at ${new Date(row.at).toISOString()}`).join('; ')}; one cached asynchronous Windows probe; malformed planner row rejected and alerted once; both window cutoffs observed; no real agents.`)
    const exited = new Promise<void>(resolve => child!.once('exit', () => resolve()))
    child.kill('SIGTERM'); await exited
    expect(output).toContain('Weekly scheduler stopped; running agents preserved.')
  } finally {
    if (child?.exitCode === null) { const exited = new Promise<void>(resolve => child!.once('exit', () => resolve())); child.kill('SIGTERM'); await exited }
    await rm(root, { recursive: true, force: true })
  }
}, 120_000)

it.skipIf(process.platform !== 'linux').concurrent('watches the work a disabled lane left running, starts nothing, and ends with it', async () => {
  const root = await mkdtemp(join(tmpdir(), 'positronic-weekly-disabled-'))
  const children: ReturnType<typeof spawn>[] = []
  try {
    const { config, folder, home, bin } = await prepare(root)
    const log = join(root, 'terminal.json'), state = join(root, 'state', 'positronic', 'nova')
    await writeFile(log, '[]\n')
    const args = ['--import', 'tsx', 'apps/cli/src/bin.ts', 'schedule', 'run', '--folder', folder, '--lane', 'daily']
    const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: join(root, 'config'), XDG_STATE_HOME: join(root, 'state'), XDG_CACHE_HOME: join(root, 'cache'),
      PATH: `${bin}:${process.env.PATH}`, FAKE_TERMINAL_LOG: log, WSL_DISTRO_NAME: 'test-wsl', FAKE_WINDOWS_LOG: join(root, 'windows.jsonl') }
    const scheduler = () => {
      const child = spawn(process.execPath, args, { env, stdio: ['ignore', 'pipe', 'pipe'] })
      children.push(child)
      const run = { child, output: '', exited: new Promise<number | null>(resolve => child.once('close', resolve)) }
      child.stdout.on('data', data => { run.output += String(data) }); child.stderr.on('data', data => { run.output += String(data) })
      return run
    }
    const until = async (run: ReturnType<typeof scheduler>, done: () => Promise<boolean>) => {
      const deadline = Date.now() + 40_000
      while (!await done()) {
        if ((run.child.exitCode !== null && !await done()) || Date.now() > deadline) throw new Error(`Scheduler did not get there: ${run.output}`)
        await delay(100)
      }
    }
    const launched = async () => (JSON.parse(await readFile(log, 'utf8').catch(() => '[]') || '[]') as { name: string }[]).map(row => row.name)
    const snapshot = () => weeklyStateFile.read(join(state, 'schedule/daily/state.json'))

    const first = scheduler()
    await until(first, async () => (await snapshot())?.running.some(row => row.id === 'unity-row') === true)
    first.child.kill('SIGTERM')
    await first.exited
    await writeConfig({ ...config, lanes: config.lanes.map(lane => ({ ...lane, on: false })) })

    const second = scheduler()
    await until(second, async () => second.output.includes('Lane daily is off. Watching the work it left running; nothing new starts.'))
    await mkdir(join(state, 'sentinels'), { recursive: true })
    await writeFile(join(state, 'sentinels', 'unity-row.json'), JSON.stringify({
      task: 'unity-row', finished_at: new Date().toISOString(), elapsed_minutes: 0, status: 'done', outcome: 'Entry point proof.', next: null, produced: [],
      checks: [
        { kind: 'self-check', name: 'fake terminal', result: 'passed', evidence: 'recorded launch' },
        { kind: 'full-flow', name: 'fake terminal', result: 'passed', evidence: 'recorded launch' },
      ],
    }))
    await until(second, async () => second.output.includes('weekly scheduler stopped'))
    expect([await second.exited, second.output]).toEqual([0, expect.stringContaining('Lane daily is off and its work has ended; weekly scheduler stopped.')])
    expect(await launched()).toEqual(['unity-row'])
    expect((await snapshot())?.runs.map(run => [run.occurrence.title, run.closed])).toEqual([['Unity lab', true]])

    // Nothing is left to watch, so the lane is refused again.
    await expect(promisify(execFile)(process.execPath, args, { env, timeout: 30_000 })).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('Name an enabled lane') })
  } finally {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) { const exited = new Promise<void>(resolve => child.once('exit', () => resolve())); child.kill('SIGTERM'); await exited }
    await rm(root, { recursive: true, force: true })
  }
}, 120_000)
