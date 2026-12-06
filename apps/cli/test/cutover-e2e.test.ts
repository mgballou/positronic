import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, test } from 'vitest'
import { questions, readConfig, writeConfig } from '../src/install-config.js'
import { STAGED_DIRECTORY } from '../src/schedule-stage.js'
import { jobDirectory, jobFiles } from '../src/scheduler-files.js'

const platform = process.platform === 'darwin' ? 'darwin' : 'linux'
const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const legacyId = 'dev.assistant-core.codex'
const modelPath = resolve(dirname(fileURLToPath(import.meta.url)), 'fixtures/service-manager-model.mjs')

type Legacy = { time?: string; zone?: string; lane?: string }

/** Legacy assistant-core job files for a lane. */
function legacyFiles(folder: string, lane: string, legacy: Legacy): Record<string, string> {
  const [hour, minute] = (legacy.time ?? '23:00').split(':').map(Number) as [number, number]
  const argumentLane = legacy.lane ?? lane
  const id = `${legacyId}.${lane}`
  if (platform === 'darwin') {
    return {
      [`${id}.plist`]: `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>Label</key><string>${id}</string><key>ProgramArguments</key><array><string>/usr/bin/node</string><string>/legacy/cli.mjs</string><string>wake</string><string>--lane</string><string>${argumentLane}</string></array><key>WorkingDirectory</key><string>${folder}</string>${legacy.zone === undefined ? '' : `<key>EnvironmentVariables</key><dict><key>TZ</key><string>${legacy.zone}</string></dict>`}<key>StartCalendarInterval</key><dict><key>Hour</key><integer>${hour}</integer><key>Minute</key><integer>${minute}</integer></dict></dict></plist>\n`,
    }
  }
  return {
    [`${id}.timer`]: `[Unit]\nDescription=assistant-core ${lane}\n[Timer]\nOnCalendar=*-*-* ${legacy.time ?? '23:00'}:00\nPersistent=true\n[Install]\nWantedBy=timers.target\n`,
    [`${id}.service`]: `[Unit]\nDescription=assistant-core ${lane}\n[Service]\nType=oneshot\nWorkingDirectory=${folder}\n${legacy.zone === undefined ? '' : `Environment=TZ=${legacy.zone}\n`}ExecStart=/usr/bin/node /legacy/cli.mjs wake --folder ${folder} --lane ${argumentLane}\n`,
  }
}

async function writeToolStubs(tools: string): Promise<void> {
  await mkdir(tools, { recursive: true })
  for (const name of ['systemctl', 'launchctl', 'loginctl', 'herdr']) {
    const script = `#!/bin/sh\nexec "${process.execPath}" "${modelPath}" ${name} "$@"\n`
    await writeFile(join(tools, name), script)
    await chmod(join(tools, name), 0o755)
  }
}

async function writeInstanceConfig(home: string, lanes: string) {
  const answers = ['nova', join(home, 'instance'), 'codex', '', lanes]
  const config = await questions(async () => answers.shift()!, home)
  for (const lane of config.lanes) lane.on = false
  config.runtime = join(home, 'positronic.mjs')
  await writeFile(config.runtime, '#!/bin/sh\nexit 0\n')
  await chmod(config.runtime, 0o755)
  await mkdir(config.folder, { recursive: true })
  await writeFile(join(config.folder, 'positronic.config.json'), `${JSON.stringify(config, null, 2)}\n`)
  return config
}

async function cutoverScenario(lanes = 'night@23:00-07:00,morning@07:00-10:00') {
  const home = await mkdtemp(join(tmpdir(), 'positronic-cutover-e2e-'))
  const tools = join(home, 'tools')
  await writeToolStubs(tools)

  const scheduler = jobDirectory(home, platform)
  await mkdir(scheduler, { recursive: true })
  const statePath = join(home, 'model-state.json')

  const initialJobs: Record<string, { enabled: boolean; active: boolean }> = platform === 'darwin'
    ? { 'dev.assistant-core.codex.night': { enabled: true, active: true }, 'dev.assistant-core.codex.morning': { enabled: true, active: true } }
    : { 'dev.assistant-core.codex.night.timer': { enabled: true, active: true }, 'dev.assistant-core.codex.morning.timer': { enabled: true, active: true } }
  await writeFile(statePath, `${JSON.stringify({ jobs: initialJobs, calls: [], overlaps: [] }, null, 2)}\n`)

  const config = await writeInstanceConfig(home, lanes)
  const nightLegacy = legacyFiles(config.folder, 'night', { time: '23:00' })
  const morningLegacy = legacyFiles(config.folder, 'morning', { time: '07:00' })
  const initialLegacyFiles: Record<string, string> = { ...nightLegacy, ...morningLegacy }
  for (const [file, body] of Object.entries(initialLegacyFiles)) {
    await writeFile(join(scheduler, file), body)
  }

  const invoke = (args: string[], env: Record<string, string> = {}) =>
    spawnSync(process.execPath, ['--import', 'tsx', join(repo, 'apps/cli/src/bin.ts'), ...args], {
      cwd: repo,
      encoding: 'utf8',
      timeout: 30_000,
      env: {
        ...process.env,
        HOME: home,
        XDG_CONFIG_HOME: join(home, 'xdg/config'),
        XDG_DATA_HOME: join(home, 'xdg/data'),
        XDG_STATE_HOME: join(home, 'xdg/state'),
        PATH: `${tools}:${process.env.PATH ?? ''}`,
        POSITRONIC_MODEL_STATE: statePath,
        POSITRONIC_MODEL_UNITS: scheduler,
        POSITRONIC_MODEL_INSTANCE: config.folder,
        ...env,
      },
    })

  const getOwners = (): Record<string, string[]> => {
    const res = spawnSync(process.execPath, [modelPath, 'owners'], {
      encoding: 'utf8',
      env: { ...process.env, POSITRONIC_MODEL_STATE: statePath, POSITRONIC_MODEL_UNITS: scheduler },
    })
    if (res.status !== 0) throw new Error(`owners probe failed: ${res.stderr}`)
    return JSON.parse(res.stdout.trim()) as Record<string, string[]>
  }

  const getState = async () =>
    JSON.parse(await readFile(statePath, 'utf8')) as {
      jobs: Record<string, { enabled: boolean; active: boolean }>
      calls: string[]
      overlaps: string[]
    }

  return {
    home,
    config,
    scheduler,
    statePath,
    initialLegacyFiles,
    invoke,
    getOwners,
    getState,
    cleanup: async () => rm(home, { recursive: true, force: true }),
  }
}

type Scenario = Awaited<ReturnType<typeof cutoverScenario>>

const triggerName = (label: string): string => platform === 'darwin' ? label : `${label}.timer`
const triggerFileName = (name: string): string => platform === 'darwin' ? `${name}.plist` : name
const handoverState = async (s: Scenario): Promise<string> =>
  (JSON.parse(await readFile(join(s.scheduler, STAGED_DIRECTORY, 'handover-night.json'), 'utf8')) as { state: string }).state

async function verifyStageAndCutoverNight(s: Scenario, stagedDir: string, legacyMorning: string, legacyNight: string, positronicNight: string) {
  const staged = s.invoke(['schedule', 'stage', '--folder', s.config.folder])
  expect(staged.status, staged.stderr).toBe(0)
  expect(staged.stdout).toContain('Comparison: matched')
  expect(staged.stdout).toContain('none is loaded or enabled')
  expect(staged.stdout).toContain(`Legacy still active: ${triggerFileName(legacyMorning)}, ${triggerFileName(legacyNight)}`)

  const stagedJson = JSON.parse(await readFile(join(stagedDir, 'staged.json'), 'utf8')) as { differences: unknown[]; enabled: boolean }
  expect(stagedJson.enabled).toBe(false)
  expect(stagedJson.differences).toEqual([])
  expect(s.getOwners()).toEqual({ morning: [legacyMorning], night: [legacyNight] })
  expect((await s.getState()).overlaps).toEqual([])

  const onNight = s.invoke(['lane', 'on', 'night', '--folder', s.config.folder])
  expect(onNight.status, onNight.stderr).toBe(0)
  expect(onNight.stdout).toContain('Lane jobs loaded')

  const handoverNight = JSON.parse(await readFile(join(stagedDir, 'handover-night.json'), 'utf8')) as { state: string; legacy: string[] }
  expect(handoverNight.state).toBe('handed-over')
  expect(handoverNight.legacy).toContain(triggerFileName(legacyNight))
  expect(s.getOwners()).toEqual({ morning: [legacyMorning], night: [positronicNight] })
  expect((await s.getState()).overlaps).toEqual([])
}

async function verifyInjectedMorningFailure(s: Scenario, stagedDir: string, legacyMorning: string, positronicNight: string) {
  const onMorningFailed = s.invoke(
    ['lane', 'on', 'morning', '--folder', s.config.folder],
    { POSITRONIC_MODEL_FAIL_START: 'dev.positronic.nova.morning' },
  )
  expect(onMorningFailed.status).toBe(1)
  expect(onMorningFailed.stderr).toContain('injected failure')
  expect(onMorningFailed.stderr).toContain(`Legacy job restored: ${legacyMorning}`)

  const handoverMorning = JSON.parse(await readFile(join(stagedDir, 'handover-morning.json'), 'utf8')) as { state: string }
  expect(handoverMorning.state).toBe('restored')

  const configAfterFailedOn = await readConfig(s.config.folder)
  expect(configAfterFailedOn.lanes.find(l => l.name === 'morning')?.on).toBe(false)
  expect(s.getOwners()).toEqual({ morning: [legacyMorning], night: [positronicNight] })
  expect((await s.getState()).overlaps).toEqual([])
}

async function verifyNightRollbackCycle(s: Scenario, stagedDir: string, legacyMorning: string, legacyNight: string) {
  const liveRollback = s.invoke(['lane', 'rollback', 'night', '--folder', s.config.folder])
  expect(liveRollback.status, liveRollback.stderr).toBe(0)
  expect(s.getOwners()).toEqual({ morning: [legacyMorning], night: [legacyNight] })
  expect((await s.getState()).overlaps).toEqual([])
  const onAgain = s.invoke(['lane', 'on', 'night', '--folder', s.config.folder])
  expect(onAgain.status, onAgain.stderr).toBe(0)

  const rollbackNightFailed = s.invoke(
    ['lane', 'rollback', 'night', '--folder', s.config.folder],
    { POSITRONIC_MODEL_FAIL_START: 'dev.assistant-core.codex.night' },
  )
  expect(rollbackNightFailed.status).toBe(1)
  expect(rollbackNightFailed.stderr).toContain('no dispatcher runs lane night')
  expect(rollbackNightFailed.stderr).toContain('repeat this command')

  const handoverNightFailed = JSON.parse(await readFile(join(stagedDir, 'handover-night.json'), 'utf8')) as { state: string }
  expect(handoverNightFailed.state).toBe('rollback-failed')

  const configAfterFailedRollback = await readConfig(s.config.folder)
  expect(configAfterFailedRollback.lanes.find(l => l.name === 'night')?.on).toBe(false)
  expect(s.getOwners()).toEqual({ morning: [legacyMorning] })
  expect((await s.getState()).overlaps).toEqual([])

  if (platform === 'linux') {
    const legacyState = (await s.getState()).jobs[legacyNight]
    expect(legacyState).toEqual({ enabled: true, active: false })
  }

  const rollbackNightRepeated = s.invoke(['lane', 'rollback', 'night', '--folder', s.config.folder])
  expect(rollbackNightRepeated.status, rollbackNightRepeated.stderr).toBe(0)
  expect(rollbackNightRepeated.stdout).toContain('Lane night rolled back')

  const handoverNightSuccess = JSON.parse(await readFile(join(stagedDir, 'handover-night.json'), 'utf8')) as { state: string }
  expect(handoverNightSuccess.state).toBe('rolled-back')
  expect(s.getOwners()).toEqual({ morning: [legacyMorning], night: [legacyNight] })
  expect((await s.getState()).overlaps).toEqual([])
}

async function verifyLegacyIntactAndRestage(s: Scenario, stagedDir: string, legacyMorning: string, legacyNight: string) {
  for (const [file, originalContent] of Object.entries(s.initialLegacyFiles)) {
    const currentContent = await readFile(join(s.scheduler, file), 'utf8')
    expect(currentContent).toBe(originalContent)
  }

  const restaged = s.invoke(['schedule', 'stage', '--folder', s.config.folder])
  expect(restaged.status, restaged.stderr).toBe(0)
  expect(restaged.stdout).toContain('Comparison: matched')
  expect(restaged.stdout).toContain('none is loaded or enabled')

  const restagedJson = JSON.parse(await readFile(join(stagedDir, 'staged.json'), 'utf8')) as { differences: unknown[] }
  expect(restagedJson.differences).toEqual([])

  expect(s.getOwners()).toEqual({ morning: [legacyMorning], night: [legacyNight] })
  const finalState = await s.getState()
  expect(finalState.overlaps).toEqual([])
  expect(finalState.calls.length).toBeGreaterThan(0)
}

describe('cutover end-to-end', () => {
  test('proves disabled staging, one-owner handover, rollback after failure, and re-stage with no overlaps', async () => {
    const s = await cutoverScenario()
    try {
      const legacyNight = platform === 'darwin' ? 'dev.assistant-core.codex.night' : 'dev.assistant-core.codex.night.timer'
      const legacyMorning = platform === 'darwin' ? 'dev.assistant-core.codex.morning' : 'dev.assistant-core.codex.morning.timer'
      const positronicNight = platform === 'darwin' ? 'dev.positronic.nova.night' : 'dev.positronic.nova.night.timer'
      const stagedDir = join(s.scheduler, STAGED_DIRECTORY)

      expect(s.getOwners()).toEqual({ morning: [legacyMorning], night: [legacyNight] })
      expect((await s.getState()).overlaps).toEqual([])

      await verifyStageAndCutoverNight(s, stagedDir, legacyMorning, legacyNight, positronicNight)
      await verifyInjectedMorningFailure(s, stagedDir, legacyMorning, positronicNight)
      await verifyNightRollbackCycle(s, stagedDir, legacyMorning, legacyNight)
      await verifyLegacyIntactAndRestage(s, stagedDir, legacyMorning, legacyNight)
    } finally {
      await s.cleanup()
    }
  })

  test('refuses rollback and changes nothing if a legacy job file was deleted', async () => {
    const s = await cutoverScenario()
    try {
      const staged = s.invoke(['schedule', 'stage', '--folder', s.config.folder])
      expect(staged.status, staged.stderr).toBe(0)
      const on = s.invoke(['lane', 'on', 'night', '--folder', s.config.folder])
      expect(on.status, on.stderr).toBe(0)

      const legacyNightFile = platform === 'darwin' ? 'dev.assistant-core.codex.night.plist' : 'dev.assistant-core.codex.night.timer'
      await rm(join(s.scheduler, legacyNightFile))

      const res = s.invoke(['lane', 'rollback', 'night', '--folder', s.config.folder])
      expect(res.status).toBe(1)
      expect(res.stderr).toContain(`Rollback refused: legacy job ${legacyNightFile} is gone`)
      expect(res.stderr).toContain('Nothing was changed')

      const positronicNight = platform === 'darwin' ? 'dev.positronic.nova.night' : 'dev.positronic.nova.night.timer'
      const legacyMorning = platform === 'darwin' ? 'dev.assistant-core.codex.morning' : 'dev.assistant-core.codex.morning.timer'
      expect(s.getOwners()).toEqual({ morning: [legacyMorning], night: [positronicNight] })
      expect((await s.getState()).overlaps).toEqual([])
    } finally {
      await s.cleanup()
    }
  })
})

test.each(['config', 'capabilities', 'interrupt', 'after-start'] as const)('recovers a %s failure after stopping the legacy trigger', async (fault) => {
  if (fault === 'config' && process.getuid?.() === 0) return
  const s = await cutoverScenario()
  const folder = ['--folder', s.config.folder]
  const legacyNight = triggerName(`${legacyId}.night`)
  try {
    expect(s.invoke(['schedule', 'stage', ...folder]).status).toBe(0)
    const failed = s.invoke(['lane', 'on', 'night', ...folder], { POSITRONIC_MODEL_FENCE_FAULT: fault })
    if (fault === 'interrupt' || fault === 'after-start') {
      expect(failed.signal).toBe('SIGKILL')
      expect(await handoverState(s)).toBe('fencing')
      expect(s.getOwners().night).toEqual(fault === 'interrupt' ? undefined : [triggerName('dev.positronic.nova.night')])
      const blocked = s.invoke(['schedule', ...folder])
      expect(blocked.status).toBe(1)
      expect(blocked.stderr).toContain('unfinished handover')
      const otherLane = s.invoke(['lane', 'on', 'morning', ...folder])
      expect(otherLane.status).toBe(1)
      expect(otherLane.stderr).toContain('Lane night has an unfinished handover')
      expect(s.getOwners().morning).toEqual([triggerName(`${legacyId}.morning`)])
      const recovered = s.invoke(['lane', 'on', 'night', ...folder])
      expect(recovered.stderr).toContain('Legacy job restored')
      expect(recovered.status).toBe(1)
    } else {
      expect(failed.status).toBe(1)
      expect(failed.stderr).toContain('Legacy job restored')
      if (fault === 'config') await chmod(s.config.folder, 0o755)
      else await rm(join(s.config.folder, 'CAPABILITIES.md'), { recursive: true })
    }
    expect(await handoverState(s)).toBe('restored')
    expect((await readConfig(s.config.folder)).lanes.find(lane => lane.name === 'night')?.on).toBe(false)
    expect(s.getOwners().night).toEqual([legacyNight])
    const retried = s.invoke(['lane', 'on', 'night', ...folder])
    expect(retried.status, retried.stderr).toBe(0)
    expect(s.getOwners().night).toEqual([triggerName('dev.positronic.nova.night')])
    expect((await s.getState()).overlaps).toEqual([])
  } finally {
    await chmod(s.config.folder, 0o755)
    await s.cleanup()
  }
}, 60_000)

test('completes a rollback interrupted after stopping the Positronic trigger', async () => {
  const s = await cutoverScenario()
  const folder = ['--folder', s.config.folder]
  try {
    expect(s.invoke(['schedule', 'stage', ...folder]).status).toBe(0)
    expect(s.invoke(['lane', 'on', 'night', ...folder]).status).toBe(0)
    const interrupted = s.invoke(['lane', 'rollback', 'night', ...folder], { POSITRONIC_MODEL_FENCE_FAULT: 'rollback' })
    expect(interrupted.signal).toBe('SIGKILL')
    expect(await handoverState(s)).toBe('rolling-back')
    expect(s.getOwners().night).toBeUndefined()
    const recovered = s.invoke(['lane', 'rollback', 'night', ...folder])
    expect(recovered.status, recovered.stderr).toBe(0)
    expect(await handoverState(s)).toBe('rolled-back')
    expect(s.getOwners().night).toEqual([triggerName(`${legacyId}.night`)])
    expect((await s.getState()).overlaps).toEqual([])
  } finally { await s.cleanup() }
}, 60_000)

test('records a failed automatic restore and safely retries rollback', async () => {
  const s = await cutoverScenario()
  const folder = ['--folder', s.config.folder]
  try {
    expect(s.invoke(['schedule', 'stage', ...folder]).status).toBe(0)
    const failed = s.invoke(['lane', 'on', 'night', ...folder], {
      POSITRONIC_MODEL_FAIL_START: 'dev.positronic.nova.night,dev.assistant-core.codex.night',
    })
    expect(failed.status).toBe(1)
    expect(failed.stderr).toContain('did not start')
    expect(await handoverState(s)).toBe('rollback-failed')
    expect(s.getOwners().night).toBeUndefined()
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const recovered = s.invoke(['lane', 'rollback', 'night', ...folder])
      expect(recovered.status, recovered.stderr).toBe(0)
      expect(s.getOwners().night).toEqual([triggerName(`${legacyId}.night`)])
    }
    expect((await s.getState()).overlaps).toEqual([])
  } finally { await s.cleanup() }
}, 60_000)

test.skipIf(platform !== 'linux')('fencing a .service-only legacy unit does not write a triggerless handover record that bricks scheduler commands', async () => {
  const s = await cutoverScenario()
  const folder = ['--folder', s.config.folder]
  try {
    expect(s.invoke(['schedule', 'stage', ...folder]).status).toBe(0)
    const state = await s.getState()
    state.jobs['dev.assistant-core.codex.night.timer'] = { enabled: false, active: false }
    state.jobs['dev.assistant-core.codex.night.service'] = { enabled: false, active: true }
    await writeFile(s.statePath, `${JSON.stringify(state, null, 2)}\n`)

    const onNight = s.invoke(['lane', 'on', 'night', ...folder])
    expect(onNight.status, onNight.stderr).toBe(0)
    expect(onNight.stdout).toContain('Lane jobs loaded')
    expect((await s.getState()).jobs['dev.assistant-core.codex.night.service']?.active).toBe(false)
    await expect(readFile(join(s.scheduler, STAGED_DIRECTORY, 'handover-night.json'), 'utf8')).rejects.toThrow()

    expect(s.invoke(['schedule', ...folder]).status).toBe(0)
    expect(s.invoke(['lane', 'on', 'morning', ...folder]).status).toBe(0)
    expect(s.invoke(['lane', 'off', 'night', ...folder]).status).toBe(0)
    const rollback = s.invoke(['lane', 'rollback', 'night', ...folder])
    expect(rollback.status).toBe(1)
    expect(rollback.stderr).toContain('No handover record for lane night')
  } finally { await s.cleanup() }
}, 60_000)

test('restoreHandover removes unloaded Positronic unit files when schedule() fails on another lane collision', async () => {
  const s = await cutoverScenario()
  const folder = ['--folder', s.config.folder]
  try {
    expect(s.invoke(['schedule', 'stage', ...folder]).status).toBe(0)
    const night = s.config.lanes.find(lane => lane.name === 'night')!
    const morning = s.config.lanes.find(lane => lane.name === 'morning')!
    morning.on = true
    await writeConfig(s.config)
    for (const [file, body] of Object.entries(jobFiles(s.config, night, process.execPath, join(repo, 'apps/cli/src/bin.ts'), platform))) {
      await writeFile(join(s.scheduler, file), body)
    }

    const failed = s.invoke(['lane', 'on', 'night', ...folder])
    expect(failed.status).toBe(1)
    expect(failed.stderr).toContain('Scheduler collision')
    expect(failed.stderr).toContain('Legacy job restored')
    const leftover = (await readdir(s.scheduler)).filter(file => file.startsWith('dev.positronic.nova.night.'))
    expect(leftover).toEqual([])
    expect(s.getOwners().night).toEqual([triggerName(`${legacyId}.night`)])
    expect((await s.getState()).overlaps).toEqual([])
  } finally { await s.cleanup() }
}, 60_000)

test.skipIf(process.getuid?.() === 0)('restoreHandover refuses to restart legacy while a Positronic unit file remains on disk', async () => {
  const s = await cutoverScenario()
  const folder = ['--folder', s.config.folder]
  try {
    expect(s.invoke(['schedule', 'stage', ...folder]).status).toBe(0)
    const night = s.config.lanes.find(lane => lane.name === 'night')!
    for (const [file, body] of Object.entries(jobFiles(s.config, night, process.execPath, join(repo, 'apps/cli/src/bin.ts'), platform))) {
      await writeFile(join(s.scheduler, file), body)
    }
    await chmod(s.scheduler, 0o555)

    const failed = s.invoke(['lane', 'on', 'night', ...folder])
    expect(failed.status).toBe(1)
    expect(failed.stderr).toContain('was not restarted')
    expect(s.getOwners().night).toBeUndefined()
    expect(await handoverState(s)).toBe('fencing')

    await chmod(s.scheduler, 0o755)
    const recovered = s.invoke(['lane', 'on', 'night', ...folder])
    expect(recovered.status).toBe(1)
    expect(recovered.stderr).toContain('Legacy job restored')
    expect(await handoverState(s)).toBe('restored')
    expect((await readdir(s.scheduler)).filter(file => file.startsWith('dev.positronic.nova.night.'))).toEqual([])
    expect(s.getOwners().night).toEqual([triggerName(`${legacyId}.night`)])
  } finally {
    await chmod(s.scheduler, 0o755).catch(() => undefined)
    await s.cleanup()
  }
}, 60_000)
