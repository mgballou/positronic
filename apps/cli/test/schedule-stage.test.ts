import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, test } from 'vitest'
import { boot } from '../../daemon/src/main.js'
import { questions } from '../src/install-config.js'
import { shellQuote } from '../src/chat.js'
import { parsePlist, parseTimer, nextDaily } from '../src/schedule-parse.js'
import { compareJobs, STAGED_DIRECTORY } from '../src/schedule-stage.js'
import { jobDirectory } from '../src/scheduler-files.js'

const platform = process.platform === 'darwin' ? 'darwin' : 'linux'
const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const legacyId = 'dev.assistant-core.codex'

type Legacy = { time?: string; zone?: string; lane?: string }

/** An assistant-core job as it sits on a host: written by hand, not by Positronic's generator. */
function legacyFiles(folder: string, lane: string, legacy: Legacy): Record<string, string> {
  const [hour, minute] = (legacy.time ?? '23:00').split(':').map(Number) as [number, number]
  const argumentLane = legacy.lane ?? lane
  const id = `${legacyId}.${lane}`
  if (platform === 'darwin') return { [`${id}.plist`]: `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>Label</key><string>${id}</string><key>ProgramArguments</key><array><string>/usr/bin/node</string><string>/legacy/cli.mjs</string><string>wake</string><string>--lane</string><string>${argumentLane}</string></array><key>WorkingDirectory</key><string>${folder}</string>${legacy.zone === undefined ? '' : `<key>EnvironmentVariables</key><dict><key>TZ</key><string>${legacy.zone}</string></dict>`}<key>StartCalendarInterval</key><dict><key>Hour</key><integer>${hour}</integer><key>Minute</key><integer>${minute}</integer></dict></dict></plist>\n` }
  return {
    [`${id}.timer`]: `[Unit]\nDescription=assistant-core ${lane}\n[Timer]\nOnCalendar=*-*-* ${legacy.time ?? '23:00'}:00\nPersistent=true\n[Install]\nWantedBy=timers.target\n`,
    [`${id}.service`]: `[Unit]\nDescription=assistant-core ${lane}\n[Service]\nType=oneshot\nWorkingDirectory=${folder}\n${legacy.zone === undefined ? '' : `Environment=TZ=${legacy.zone}\n`}ExecStart=/usr/bin/node /legacy/cli.mjs wake --folder ${folder} --lane ${argumentLane}\n`,
  }
}

async function scenario(lanes = 'night@23:00-07:00') {
  const home = await mkdtemp(join(tmpdir(), 'positronic-stage-'))
  const tools = join(home, 'tools')
  const log = join(home, 'tool-calls.log')
  const answers = ['nova', join(home, 'instance'), 'codex', '', lanes]
  const config = await questions(async () => answers.shift()!, home)
  for (const lane of config.lanes) lane.on = false
  const runtime = join(home, 'positronic.mjs')
  config.runtime = runtime
  await mkdir(config.folder, { recursive: true })
  await writeFile(join(config.folder, 'positronic.config.json'), `${JSON.stringify(config, null, 2)}\n`)
  await mkdir(tools, { recursive: true })
  const stub = async (name: string) => {
    // Answers only the read-only state probes. Anything else is recorded and refused.
    const script = [
      '#!/bin/sh',
      `printf '${name} %s\\n' "$*" >> "$POSITRONIC_STUB_LOG"`,
      // The legacy job is "active" until something disables it; the fenced file records that it was.
      'legacy_active() { [ "$POSITRONIC_LEGACY" = active ] && [ ! -e "$POSITRONIC_STUB_FENCED" ]; }',
      'case " $* " in *" is-enabled "*) code=1 ;; *" print "*) code=113 ;; *) code=3 ;; esac',
      // Positronic's own job is "active" from its enable until its stop; the running file records that it is.
      'case " $* " in *dev.positronic.*) case " $* " in *" is-active "*|*" is-enabled "*|*" print "*)',
      '  if [ -e "$POSITRONIC_STUB_RUNNING" ]; then exit 0; fi; echo \'Unit not loaded\' >&2; exit $code ;; esac ;; esac',
      'case " $* " in *" is-active "*|*" is-enabled "*|*" print "*)',
      "  if legacy_active; then exit 0; fi",
      "  case \"$POSITRONIC_LEGACY\" in bus) echo 'Failed to connect to user scope bus' >&2; exit 1 ;; *) echo 'Unit not loaded' >&2; exit $code ;; esac ;;",
      'esac',
      'if [ "$POSITRONIC_STUB_ALLOW" = 1 ]; then',
      '  case " $* " in',
      '    *" agent get "*) echo \'{"result":{"agent":{"interactive_ready":true,"agent_status":"idle"}}}\'; exit 0 ;;',
      '    *dev.assistant-core.*) case " $* " in *" disable "*|*" stop "*|*" bootout "*) [ "$POSITRONIC_STUB_STUCK" = 1 ] || : > "$POSITRONIC_STUB_FENCED" ;;',
      // A legacy start while Positronic still runs the lane is the overlap a rollback must never cause.
      '      *" enable "*|*" bootstrap "*) if [ -e "$POSITRONIC_STUB_RUNNING" ]; then echo "BOTH ACTIVE" >> "$POSITRONIC_STUB_LOG"; exit 1; fi',
      '        [ "$POSITRONIC_STUB_LEGACY_FAIL" = 1 ] && { echo "legacy start failed" >&2; exit 1; }; rm -f "$POSITRONIC_STUB_FENCED" ;; esac; exit 0 ;;',
      '    *dev.positronic.*) case " $* " in *" enable "*|*" bootstrap "*) if legacy_active; then echo "BOTH ACTIVE" >> "$POSITRONIC_STUB_LOG"; exit 1; fi; [ "$POSITRONIC_STUB_FAIL_ENABLE" = 1 ] && { echo "enable failed" >&2; exit 1; }; : > "$POSITRONIC_STUB_RUNNING" ;;',
      '      *" disable "*|*" stop "*|*" bootout "*) [ "$POSITRONIC_STUB_POSITRONIC_STUCK" = 1 ] || rm -f "$POSITRONIC_STUB_RUNNING" ;; esac; exit 0 ;;',
      '  esac',
      '  exit 0',
      'fi',
      "echo 'refused by the stage test' >&2",
      'exit 1',
      '',
    ].join('\n')
    await writeFile(join(tools, name), script)
    await chmod(join(tools, name), 0o755)
  }
  for (const name of ['systemctl', 'launchctl', 'loginctl', 'herdr']) await stub(name)
  const scheduler = jobDirectory(home, platform)
  await mkdir(scheduler, { recursive: true })
  const writeLegacy = async (directory: string, files: Record<string, string>) => { for (const [file, body] of Object.entries(files)) await writeFile(join(directory, file), body) }
  const bin = join(repo, 'apps/cli/src/bin.ts')
  await writeFile(runtime, `#!/bin/sh\nexec ${shellQuote(process.execPath)} --import tsx ${shellQuote(bin)} "$@"\n`, { mode: 0o755 })
  const execute = (program: string, args: string[], env: Record<string, string> = {}) => spawnSync(program, args, {
    cwd: repo, encoding: 'utf8', timeout: 30_000,
    env: { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, 'xdg/config'), XDG_DATA_HOME: join(home, 'xdg/data'), XDG_STATE_HOME: join(home, 'xdg/state'), PATH: `${tools}:${process.env['PATH'] ?? ''}`, POSITRONIC_STUB_LOG: log, POSITRONIC_STUB_FENCED: join(home, 'legacy-fenced'), POSITRONIC_STUB_RUNNING: join(home, 'positronic-running'), POSITRONIC_LEGACY: 'inactive', ...env },
  })
  const invoke = (args: string[], env: Record<string, string> = {}) => execute(process.execPath, ['--import', 'tsx', bin, ...args], env)
  const calls = async (): Promise<string[]> => (await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean)
  return { home, config, scheduler, writeLegacy, invoke, calls, paste: (recipe: string) => execute('/bin/sh', ['-c', recipe]), stage: (...extra: string[]) => ['schedule', 'stage', '--folder', config.folder, ...extra] }
}

const mutates = (calls: readonly string[]): boolean => calls.some(call => /\b(enable|disable|start|stop|bootstrap|bootout|daemon-reload|enable-linger|prompt)\b/.test(call))

test.each(['ended', 'released'])('lane off protects a live run until its run is %s', async (end) => {
  const s = await scenario()
  const { folder } = s.config
  const path = join(folder, 'positronic.config.json')
  s.config.lanes[0]!.on = true
  const before = JSON.stringify(s.config)
  await writeFile(path, before)
  const env = { HOME: s.home, XDG_STATE_HOME: join(s.home, 'xdg/state') }
  const off = () => s.invoke(['lane', 'off', 'night', '--folder', folder], { POSITRONIC_STUB_ALLOW: '1' })
  const session = await boot(['--config', folder, '--lane', 'night', '--run', 'still-settling'], env)
  try {
    const refused = off()
    expect(refused.status).toBe(1)
    expect(refused.stderr).toContain('still-settling')
    expect(await readFile(path, 'utf8')).toBe(before)
    expect(await s.calls()).toEqual([])
    if (end === 'released') await session.close()
    else await session.log.append({
      kind: 'run.ended', outcome: 'finished', at: session.now, origin: { kind: 'schedule' }, causedBy: null,
    })
    const allowed = off()
    expect(allowed.status, allowed.stderr).toBe(0)
  } finally {
    await session.close()
    await rm(s.home, { recursive: true, force: true })
  }
}, 60_000)

describe('positronic schedule stage', () => {
  test('stages disabled jobs from the real generator and reports a matching comparison', async () => {
    const s = await scenario()
    try {
      await s.writeLegacy(s.scheduler, legacyFiles(s.config.folder, 'night', {}))
      const done = s.invoke(s.stage())
      expect(done.status, done.stderr).toBe(0)
      expect(done.stdout).toContain('none is loaded or enabled')
      expect(done.stdout).toContain('Comparison: matched')
      const staged = join(s.scheduler, STAGED_DIRECTORY)
      const names = (await readdir(staged)).sort()
      expect(names).toEqual([platform === 'darwin' ? 'dev.positronic.nova.night.plist' : 'dev.positronic.nova.night.service', ...(platform === 'darwin' ? [] : ['dev.positronic.nova.night.timer']), 'staged.json'].sort())
      const trigger = platform === 'darwin' ? 'dev.positronic.nova.night.plist' : 'dev.positronic.nova.night.timer'
      const body = await readFile(join(staged, trigger), 'utf8')
      expect(body).toContain(platform === 'darwin' ? '<key>Hour</key><integer>23</integer>' : 'OnCalendar=*-*-* 23:00:00')
      const manifest = JSON.parse(await readFile(join(staged, 'staged.json'), 'utf8')) as { enabled: boolean; files: Record<string, string>; differences: unknown[] }
      expect(manifest.enabled).toBe(false)
      expect(manifest.differences).toEqual([])
      expect(manifest.files[trigger]).toBe(createHash('sha256').update(body).digest('hex'))
      // Nothing is live: the scheduler directory holds only the legacy job and the staging folder.
      expect((await readdir(s.scheduler)).filter(file => file.startsWith('dev.positronic.'))).toEqual([])
      expect(mutates(await s.calls())).toBe(false)
    } finally { await rm(s.home, { recursive: true, force: true }) }
  }, 60_000)

  test('reports every difference, exits 1 and still leaves the staged jobs disabled', async () => {
    const s = await scenario()
    try {
      await s.writeLegacy(s.scheduler, legacyFiles(s.config.folder, 'night', { time: '22:30', zone: 'UTC', lane: 'day' }))
      await s.writeLegacy(s.scheduler, legacyFiles(s.config.folder, 'extra', {}))
      const refused = s.invoke(s.stage(), { TZ: 'America/New_York' })
      expect(refused.status).toBe(1)
      expect(refused.stderr).toContain('Schedule mismatch: ')
      expect(refused.stderr).toContain('do not enable a lane')
      for (const line of [
        'lane night recurrence: legacy daily at 22:30; staged daily at 23:00',
        'lane night timezone: legacy UTC; staged America/New_York (host)',
        'lane night next-due: legacy ',
        `lane night routing: legacy ${legacyId}.night.${platform === 'darwin' ? 'plist' : 'timer'} runs lane day; staged lane night`,
        'lane extra routing: legacy ',
      ]) expect(refused.stdout).toContain(line)
      expect((await readdir(join(s.scheduler, STAGED_DIRECTORY))).length).toBeGreaterThan(1)
      expect(mutates(await s.calls())).toBe(false)
    } finally { await rm(s.home, { recursive: true, force: true }) }
  }, 60_000)

  test('flags a lane with no legacy job in this folder, and a legacy job in another folder', async () => {
    const s = await scenario()
    try {
      await s.writeLegacy(s.scheduler, legacyFiles(`${s.config.folder}-other`, 'night', {}))
      const refused = s.invoke(s.stage())
      expect(refused.status).toBe(1)
      expect(refused.stdout).toMatch(/lane night routing: legacy .*runs in .*instance-other/)
    } finally { await rm(s.home, { recursive: true, force: true }) }
  }, 60_000)

})

describe('positronic schedule stage: fences and directories', () => {
  test('the mismatch repair can be pasted to compare the same scheduler directory', async () => {
    const s = await scenario()
    try {
      const directory = join(s.home, "empty scheduler's folder")
      await mkdir(directory)
      const first = s.invoke(s.stage('--scheduler-dir', directory, '--json'))
      expect(first.status).toBe(1)
      expect(first.stderr).toContain('--scheduler-dir')
      const recipe = first.stderr.split('then repeat ')[1]?.trim()
      expect(recipe).toBeDefined()
      const repeated = s.paste(recipe!)
      expect(repeated.status).toBe(first.status)
      expect(repeated.stdout).toBe(first.stdout)
      expect(await readdir(s.scheduler)).toEqual([])
    } finally { await rm(s.home, { recursive: true, force: true }) }
  }, 60_000)

  test('an unreachable service manager is a difference, not a pass', async () => {
    const s = await scenario()
    try {
      await s.writeLegacy(s.scheduler, legacyFiles(s.config.folder, 'night', {}))
      const refused = s.invoke(s.stage(), { POSITRONIC_LEGACY: 'bus' })
      expect(refused.status).toBe(1)
      expect(refused.stdout).toContain('cannot tell whether legacy jobs are active')
    } finally { await rm(s.home, { recursive: true, force: true }) }
  }, 60_000)

  test('--scheduler-dir keeps the whole run inside a chosen directory, and a second run replaces stale staged jobs', async () => {
    const s = await scenario('night@23:00-07:00,morning@07:00-10:00')
    try {
      const directory = join(s.home, 'elsewhere')
      await mkdir(directory)
      await s.writeLegacy(directory, legacyFiles(s.config.folder, 'night', {}))
      await s.writeLegacy(directory, legacyFiles(s.config.folder, 'morning', { time: '07:00' }))
      const first = s.invoke(s.stage('--scheduler-dir', directory))
      expect(first.status, first.stderr + first.stdout).toBe(0)
      expect(await readdir(jobDirectory(s.home, platform))).toEqual([])
      s.config.lanes = s.config.lanes.slice(0, 1)
      await writeFile(join(s.config.folder, 'positronic.config.json'), `${JSON.stringify(s.config, null, 2)}\n`)
      const second = s.invoke(s.stage('--scheduler-dir', directory))
      expect(second.status).toBe(1)
      expect(second.stdout).toContain('lane morning routing')
      expect((await readdir(join(directory, STAGED_DIRECTORY))).some(file => file.includes('morning'))).toBe(false)
      const json = s.invoke(s.stage('--scheduler-dir', directory, '--json'))
      expect((JSON.parse(json.stdout) as { enabled: boolean }).enabled).toBe(false)
    } finally { await rm(s.home, { recursive: true, force: true }) }
  }, 60_000)

  test('prints usage and exits 1 without --folder', async () => {
    const s = await scenario()
    try {
      const bad = s.invoke(['schedule', 'stage'])
      expect(bad.status).toBe(1)
      expect(bad.stderr).toContain('usage: positronic schedule stage --folder')
    } finally { await rm(s.home, { recursive: true, force: true }) }
  }, 60_000)
})

const laneOn = (s: Awaited<ReturnType<typeof scenario>>, env: Record<string, string> = {}) => s.invoke(['lane', 'on', 'night', '--folder', s.config.folder], { POSITRONIC_STUB_ALLOW: '1', ...env })
const laneState = async (s: Awaited<ReturnType<typeof scenario>>) => (JSON.parse(await readFile(join(s.config.folder, 'positronic.config.json'), 'utf8')) as { lanes: { on: boolean }[] }).lanes[0]!.on

test('refuses a matched stage after a legacy trigger, routing, or job list changes', async () => {
  const s = await scenario()
  try {
    const original = legacyFiles(s.config.folder, 'night', {})
    await s.writeLegacy(s.scheduler, original)
    expect(s.invoke(s.stage()).status).toBe(0)
    const extra = Object.fromEntries(Object.entries(original).map(([file, body]) => [
      file.replace('.codex.', '.cursor.'), body.replaceAll('.codex.', '.cursor.'),
    ]))
    for (const change of [
      legacyFiles(s.config.folder, 'night', { time: '22:30' }),
      legacyFiles(s.config.folder, 'night', { lane: 'noon' }),
      extra,
    ]) {
      await s.writeLegacy(s.scheduler, change)
      const refused = laneOn(s)
      expect(refused.status, refused.stderr).toBe(1)
      expect(refused.stderr).toContain('Schedule stage required: legacy jobs for lane night changed after staging')
      expect(await laneState(s)).toBe(false)
      expect(mutates(await s.calls())).toBe(false)
      await s.writeLegacy(s.scheduler, original)
    }
  } finally { await rm(s.home, { recursive: true, force: true }) }
}, 60_000)

describe('positronic lane on requires a matched schedule stage', () => {
  test('refuses with no staged schedule, leaves the lane off, then passes once a matched stage exists', async () => {
    const s = await scenario()
    try {
      await s.writeLegacy(s.scheduler, legacyFiles(s.config.folder, 'night', {}))
      const refused = laneOn(s)
      expect(refused.status).toBe(1)
      expect(refused.stderr).toContain('Schedule stage required: no staged schedule')
      expect(refused.stderr).toContain(`'${s.config.runtime}' schedule stage --folder '${s.config.folder}'`)
      expect(await laneState(s)).toBe(false)
      expect(mutates(await s.calls())).toBe(false)
      expect((await readdir(s.scheduler)).filter(file => file.startsWith('dev.positronic.'))).toEqual([])

      const staged = s.invoke(s.stage())
      expect(staged.status, staged.stderr).toBe(0)
      const passed = laneOn(s)
      expect(passed.status, passed.stderr).toBe(0)
      expect(passed.stdout).toContain('Lane jobs loaded')
      expect(await laneState(s)).toBe(true)
      expect(mutates(await s.calls())).toBe(true)
    } finally { await rm(s.home, { recursive: true, force: true }) }
  }, 60_000)

  test('a lane with no legacy job in the instance folder has nothing to hand over, so it needs no stage', async () => {
    const s = await scenario()
    try {
      await s.writeLegacy(s.scheduler, legacyFiles(`${s.config.folder}-other`, 'night', {}))
      const passed = laneOn(s)
      expect(passed.status, passed.stderr).toBe(0)
      expect(await laneState(s)).toBe(true)
    } finally { await rm(s.home, { recursive: true, force: true }) }
  }, 60_000)

  test('refuses a stage that reported differences, and names the count', async () => {
    const s = await scenario()
    try {
      await s.writeLegacy(s.scheduler, legacyFiles(s.config.folder, 'night', { time: '22:30' }))
      expect(s.invoke(s.stage()).status).toBe(1)
      const refused = laneOn(s)
      expect(refused.status).toBe(1)
      expect(refused.stderr).toMatch(/Schedule stage required: the staged schedule has \d+ difference\(s\) against the legacy jobs/)
      expect(await laneState(s)).toBe(false)
      expect(mutates(await s.calls())).toBe(false)
    } finally { await rm(s.home, { recursive: true, force: true }) }
  }, 60_000)

  test('refuses a matched stage after the lane changed, and lane off needs no stage', async () => {
    const s = await scenario()
    try {
      await s.writeLegacy(s.scheduler, legacyFiles(s.config.folder, 'night', {}))
      expect(s.invoke(s.stage()).status).toBe(0)
      s.config.lanes[0]!.at = '22:00'
      await writeFile(join(s.config.folder, 'positronic.config.json'), `${JSON.stringify(s.config, null, 2)}\n`)
      const refused = laneOn(s)
      expect(refused.status).toBe(1)
      expect(refused.stderr).toContain('Schedule stage required: lane night changed after it was staged')
      expect(await laneState(s)).toBe(false)
      const off = s.invoke(['lane', 'off', 'night', '--folder', s.config.folder], { POSITRONIC_STUB_ALLOW: '1' })
      expect(off.status, off.stderr).toBe(0)
    } finally { await rm(s.home, { recursive: true, force: true }) }
  }, 60_000)
})

describe('positronic lane on hands the lane over from the legacy dispatcher', () => {
  const laneOn = (s: Awaited<ReturnType<typeof scenario>>, env: Record<string, string> = {}, lane = 'night') => s.invoke(['lane', 'on', lane, '--folder', s.config.folder], { POSITRONIC_STUB_ALLOW: '1', POSITRONIC_LEGACY: 'active', ...env })
  const laneState = async (s: Awaited<ReturnType<typeof scenario>>) => (JSON.parse(await readFile(join(s.config.folder, 'positronic.config.json'), 'utf8')) as { lanes: { on: boolean }[] }).lanes[0]!.on
  const first = (calls: readonly string[], pattern: RegExp): number => calls.findIndex(call => pattern.test(call))
  const fenceCall = /(disable|stop|bootout).*dev\.assistant-core\./
  const restoreCall = / (enable|bootstrap) .*dev\.assistant-core\./
  const startCall = / (enable|bootstrap) .*dev\.positronic\./

  async function stagedWhileLegacyRuns(lanes?: string) {
    const s = await scenario(lanes)
    for (const lane of s.config.lanes) await s.writeLegacy(s.scheduler, legacyFiles(s.config.folder, lane.name, { time: lane.at }))
    const staged = s.invoke(s.stage(), { POSITRONIC_LEGACY: 'active' })
    expect(staged.status, staged.stderr + staged.stdout).toBe(0)
    expect(staged.stdout).toContain('Legacy still active:')
    return s
  }

  test('fences the active legacy job before Positronic starts, so one dispatcher owns the lane at every step', async () => {
    const s = await stagedWhileLegacyRuns()
    try {
      const done = laneOn(s)
      expect(done.status, done.stderr).toBe(0)
      expect(done.stdout).toContain('Lane jobs loaded')
      const calls = await s.calls()
      const fenced = first(calls, fenceCall)
      const started = first(calls, startCall)
      expect(fenced, calls.join('\n')).toBeGreaterThanOrEqual(0)
      expect(started).toBeGreaterThan(fenced)
      // The stub fails any Positronic start that happens while the legacy job is still active.
      expect(calls.some(call => call === 'BOTH ACTIVE')).toBe(false)
      expect(first(calls, restoreCall)).toBe(-1)
      expect(await laneState(s)).toBe(true)
      const record = JSON.parse(await readFile(join(s.scheduler, STAGED_DIRECTORY, 'handover-night.json'), 'utf8')) as { state: string; lane: string; legacy: string[] }
      expect([record.state, record.lane]).toEqual(['handed-over', 'night'])
      expect(record.legacy.every(file => file.startsWith(`${legacyId}.night.`))).toBe(true)
      expect(record.legacy.length).toBeGreaterThan(0)
    } finally { await rm(s.home, { recursive: true, force: true }) }
  }, 60_000)

  test('fences only the legacy job of the lane it turns on', async () => {
    const s = await stagedWhileLegacyRuns('night@23:00-07:00,morning@07:00-10:00')
    try {
      const done = laneOn(s)
      expect(done.status, done.stderr).toBe(0)
      const calls = await s.calls()
      expect(calls.filter(call => fenceCall.test(call)).every(call => /\.night(?:\.|\s|$)/.test(call))).toBe(true)
      expect(calls.some(call => /dev\.assistant-core\.codex\.morning/.test(call) && /(disable|stop|bootout)/.test(call))).toBe(false)
    } finally { await rm(s.home, { recursive: true, force: true }) }
  }, 60_000)

  test('refuses and starts nothing when the legacy job stays active after the fence', async () => {
    const s = await stagedWhileLegacyRuns()
    try {
      const refused = laneOn(s, { POSITRONIC_STUB_STUCK: '1' })
      expect(refused.status).toBe(1)
      expect(refused.stderr).toContain('Scheduler collision')
      expect(await laneState(s)).toBe(false)
      const calls = await s.calls()
      expect(first(calls, startCall)).toBe(-1)
      expect((await readdir(s.scheduler)).filter(file => file.startsWith('dev.positronic.'))).toEqual([])
    } finally { await rm(s.home, { recursive: true, force: true }) }
  }, 60_000)

  test('puts the legacy job back, and leaves no Positronic job, when Positronic fails to start', async () => {
    const s = await stagedWhileLegacyRuns()
    try {
      const failed = laneOn(s, { POSITRONIC_STUB_FAIL_ENABLE: '1' })
      expect(failed.status).toBe(1)
      expect(failed.stderr).toContain('enable failed')
      expect(failed.stderr).toContain('Legacy job restored')
      expect(await laneState(s)).toBe(false)
      const calls = await s.calls()
      const fenced = first(calls, fenceCall)
      const restored = first(calls, restoreCall)
      expect(fenced).toBeGreaterThanOrEqual(0)
      expect(restored).toBeGreaterThan(fenced)
      expect(calls.some(call => call === 'BOTH ACTIVE')).toBe(false)
      expect((await readdir(s.scheduler)).filter(file => file.startsWith('dev.positronic.'))).toEqual([])
      const record = JSON.parse(await readFile(join(s.scheduler, STAGED_DIRECTORY, 'handover-night.json'), 'utf8')) as { state: string }
      expect(record.state).toBe('restored')
    } finally { await rm(s.home, { recursive: true, force: true }) }
  }, 60_000)
})

describe('positronic lane on in an instance with a lane that has no legacy job', () => {
  const laneOn = (s: Awaited<ReturnType<typeof scenario>>) => s.invoke(['lane', 'on', 'night', '--folder', s.config.folder], { POSITRONIC_STUB_ALLOW: '1', POSITRONIC_LEGACY: 'active' })
  const laneState = async (s: Awaited<ReturnType<typeof scenario>>) => (JSON.parse(await readFile(join(s.config.folder, 'positronic.config.json'), 'utf8')) as { lanes: { on: boolean }[] }).lanes[0]!.on

  test('a lane with no legacy job does not block the lane that has one', async () => {
    const s = await scenario('night@23:00-07:00,morning@07:00-10:00')
    try {
      await s.writeLegacy(s.scheduler, legacyFiles(s.config.folder, 'night', {}))
      // morning has no legacy job, so the stage reports a routing difference for it alone.
      const staged = s.invoke(s.stage(), { POSITRONIC_LEGACY: 'active' })
      expect(staged.status).toBe(1)
      expect(staged.stdout).toContain('lane morning routing')
      const done = laneOn(s)
      expect(done.status, done.stderr).toBe(0)
      expect(JSON.parse(await readFile(join(s.config.folder, 'positronic.config.json'), 'utf8')).lanes[0].on).toBe(true)
    } finally { await rm(s.home, { recursive: true, force: true }) }
  }, 60_000)

  test('a difference in the lane being turned on still refuses it', async () => {
    const s = await scenario('night@23:00-07:00,morning@07:00-10:00')
    try {
      await s.writeLegacy(s.scheduler, legacyFiles(s.config.folder, 'night', { time: '22:30' }))
      await s.writeLegacy(s.scheduler, legacyFiles(s.config.folder, 'morning', { time: '07:00' }))
      expect(s.invoke(s.stage()).status).toBe(1)
      const refused = laneOn(s)
      expect(refused.status).toBe(1)
      expect(refused.stderr).toMatch(/Schedule stage required: the staged schedule has \d+ difference\(s\) against the legacy jobs/)
      expect(await laneState(s)).toBe(false)
      expect(mutates(await s.calls())).toBe(false)
    } finally { await rm(s.home, { recursive: true, force: true }) }
  }, 60_000)
})

type Scenario = Awaited<ReturnType<typeof scenario>>
const live = { POSITRONIC_STUB_ALLOW: '1', POSITRONIC_LEGACY: 'active' }
const rollback = (s: Scenario, env: Record<string, string> = {}) => s.invoke(['lane', 'rollback', 'night', '--folder', s.config.folder], { ...live, ...env })
const handover = async (s: Scenario) => JSON.parse(await readFile(join(s.scheduler, STAGED_DIRECTORY, 'handover-night.json'), 'utf8')) as { state: string; legacy: string[] }
const nightOn = async (s: Scenario) => (JSON.parse(await readFile(join(s.config.folder, 'positronic.config.json'), 'utf8')) as { lanes: { on: boolean }[] }).lanes[0]!.on
const positronicFiles = async (s: Scenario) => (await readdir(s.scheduler)).filter(file => file.startsWith('dev.positronic.'))
const positronicStop = /(disable|stop|bootout).*dev\.positronic\./
const legacyStart = / (enable|bootstrap) .*dev\.assistant-core\./

/** A lane that `positronic lane on` handed over from a running legacy job; returns the log length at that point. */
async function handedOver(): Promise<{ s: Scenario; mark: number }> {
  const s = await scenario()
  await s.writeLegacy(s.scheduler, legacyFiles(s.config.folder, 'night', {}))
  expect(s.invoke(s.stage(), live).status).toBe(0)
  const on = s.invoke(['lane', 'on', 'night', '--folder', s.config.folder], live)
  expect(on.status, on.stderr).toBe(0)
  expect((await handover(s)).state).toBe('handed-over')
  return { s, mark: (await s.calls()).length }
}

describe('positronic lane rollback hands a lane back to the legacy dispatcher', () => {
  test('stops Positronic, confirms it is off, then starts the legacy job; never both, and a second lane on works', async () => {
    const { s, mark } = await handedOver()
    try {
      const done = rollback(s)
      expect(done.status, done.stderr).toBe(0)
      expect(done.stdout).toContain('Lane night rolled back')
      const calls = (await s.calls()).slice(mark)
      const stopped = calls.findIndex(call => positronicStop.test(call))
      const probed = calls.findIndex((call, index) => index > stopped && /(is-active|print) .*dev\.positronic\./.test(call))
      const started = calls.findIndex(call => legacyStart.test(call))
      expect(stopped, calls.join('\n')).toBeGreaterThanOrEqual(0)
      expect(probed).toBeGreaterThan(stopped)
      expect(started).toBeGreaterThan(probed)
      expect(calls).not.toContain('BOTH ACTIVE')
      expect(await nightOn(s)).toBe(false)
      expect(await positronicFiles(s)).toEqual([])
      expect((await handover(s)).state).toBe('rolled-back')
      // The rollback leaves the instance ready for another cutover.
      const again = s.invoke(['lane', 'on', 'night', '--folder', s.config.folder], live)
      expect(again.status, again.stderr).toBe(0)
      expect(await s.calls()).not.toContain('BOTH ACTIVE')
    } finally { await rm(s.home, { recursive: true, force: true }) }
  }, 90_000)

  test('leaves the legacy job stopped when the Positronic job stays active', async () => {
    const { s, mark } = await handedOver()
    try {
      const refused = rollback(s, { POSITRONIC_STUB_POSITRONIC_STUCK: '1' })
      expect(refused.status).toBe(1)
      expect(refused.stderr).toContain('is still active')
      expect(refused.stderr).toContain('was not restarted')
      const calls = (await s.calls()).slice(mark)
      expect(calls.some(call => legacyStart.test(call))).toBe(false)
      expect(calls).not.toContain('BOTH ACTIVE')
    } finally { await rm(s.home, { recursive: true, force: true }) }
  }, 90_000)

  test('trusts the service manager over the start call: a legacy job already running is rolled back', async () => {
    // launchctl bootstrap fails on a job that is already loaded, as after a finished rollback.
    const { s } = await handedOver()
    try {
      expect(rollback(s).status).toBe(0)
      const repeated = rollback(s, { POSITRONIC_STUB_LEGACY_FAIL: '1' })
      expect(repeated.status, repeated.stderr).toBe(0)
      expect(repeated.stdout).toContain('Lane night rolled back')
      expect((await handover(s)).state).toBe('rolled-back')
    } finally { await rm(s.home, { recursive: true, force: true }) }
  }, 90_000)
})

describe('positronic lane rollback refuses what it cannot finish', () => {
  test('refuses with no handover record, and changes nothing', async () => {
    const s = await scenario()
    try {
      await s.writeLegacy(s.scheduler, legacyFiles(s.config.folder, 'night', {}))
      const refused = rollback(s)
      expect(refused.status).toBe(1)
      expect(refused.stderr).toContain('No handover record for lane night')
      expect(mutates(await s.calls())).toBe(false)
    } finally { await rm(s.home, { recursive: true, force: true }) }
  }, 60_000)

  test('refuses before stopping Positronic when a legacy job file is gone', async () => {
    const { s, mark } = await handedOver()
    try {
      for (const file of (await handover(s)).legacy) await rm(join(s.scheduler, file))
      const refused = rollback(s)
      expect(refused.status).toBe(1)
      expect(refused.stderr).toMatch(/legacy job .* is gone/)
      expect(refused.stderr).toContain('Nothing was changed')
      expect(await nightOn(s)).toBe(true)
      expect(mutates((await s.calls()).slice(mark))).toBe(false)
    } finally { await rm(s.home, { recursive: true, force: true }) }
  }, 90_000)

  test('says no dispatcher runs the lane when the legacy job will not start, and a repeat finishes', async () => {
    const { s } = await handedOver()
    try {
      const failed = rollback(s, { POSITRONIC_STUB_LEGACY_FAIL: '1' })
      expect(failed.status).toBe(1)
      expect(failed.stderr).toContain('no dispatcher runs lane night')
      expect((await handover(s)).state).toBe('rollback-failed')
      expect(await positronicFiles(s)).toEqual([])
      const repeated = rollback(s)
      expect(repeated.status, repeated.stderr).toBe(0)
      expect((await handover(s)).state).toBe('rolled-back')
    } finally { await rm(s.home, { recursive: true, force: true }) }
  }, 90_000)
})

describe('schedule definition reader', () => {
  const service = (zone = '') => `[Service]\nWorkingDirectory=/work/instance\n${zone}ExecStart="/usr/bin/node" "/cli.mjs" "wake" "--lane" "night"\n`
  test('reads systemd calendars, zones and lane arguments', () => {
    expect(parseTimer('a.timer', '[Timer]\nOnCalendar=*-*-* 23:00:00\n', service()).recurrence).toEqual([{ kind: 'daily', at: '23:00' }])
    expect(parseTimer('a.timer', '[Timer]\nOnCalendar=*-*-* 06:05:00 America/New_York\n', service()).zone).toBe('America/New_York')
    expect(parseTimer('a.timer', '[Timer]\nOnCalendar=daily\n', service()).recurrence).toEqual([{ kind: 'daily', at: '00:00' }])
    expect(parseTimer('a.timer', '[Timer]\nOnCalendar=Mon *-*-* 23:00:00\n', service()).recurrence).toEqual([{ kind: 'other', raw: 'OnCalendar=Mon *-*-* 23:00:00' }])
    expect(parseTimer('a.timer', '[Timer]\nOnBootSec=5min\n', service()).recurrence).toEqual([{ kind: 'other', raw: 'no OnCalendar' }])
    const job = parseTimer('a.timer', '[Timer]\nOnCalendar=*-*-* 23:00:00\n', service('Environment="TZ=UTC"\n'))
    expect([job.argumentLane, job.folder, job.zone]).toEqual(['night', '/work/instance', 'UTC'])
  })

  test('reads launchd calendars, including a list of times and a weekday-only schedule', () => {
    const plist = (calendar: string) => `<plist><dict><key>WorkingDirectory</key><string>/w &amp; x</string>${calendar}</dict></plist>`
    const two = plist('<key>StartCalendarInterval</key><array><dict><key>Hour</key><integer>1</integer><key>Minute</key><integer>5</integer></dict><dict><key>Hour</key><integer>13</integer><key>Minute</key><integer>5</integer></dict></array>')
    expect(parsePlist('a.plist', two).recurrence).toEqual([{ kind: 'daily', at: '01:05' }, { kind: 'daily', at: '13:05' }])
    expect(parsePlist('a.plist', two).folder).toBe('/w & x')
    const weekly = plist('<key>StartCalendarInterval</key><dict><key>Weekday</key><integer>1</integer><key>Hour</key><integer>1</integer><key>Minute</key><integer>0</integer></dict>')
    expect(parsePlist('a.plist', weekly).recurrence[0]).toMatchObject({ kind: 'other' })
    expect(parsePlist('a.plist', plist('<key>StartInterval</key><integer>60</integer>')).recurrence[0]).toMatchObject({ kind: 'other' })
  })

  test('computes the next due time in a zone across a daylight-saving change', () => {
    expect(nextDaily('23:00', 'UTC', new Date('2026-11-14T12:00:00Z')).toISOString()).toBe('2026-11-14T23:00:00.000Z')
    expect(nextDaily('23:00', 'UTC', new Date('2026-11-14T23:00:00Z')).toISOString()).toBe('2026-11-15T23:00:00.000Z')
    expect(nextDaily('23:00', 'America/New_York', new Date('2026-11-14T12:00:00Z')).toISOString()).toBe('2026-11-15T04:00:00.000Z')
    // Clocks fall back on 1 November 2026: 23:00 on that night is 04:00 UTC the next day, not 03:00.
    expect(nextDaily('23:00', 'America/New_York', new Date('2026-10-31T12:00:00Z')).toISOString()).toBe('2026-11-01T03:00:00.000Z')
    expect(nextDaily('01:30', 'America/New_York', new Date('2026-11-01T12:00:00Z')).toISOString()).toBe('2026-11-02T06:30:00.000Z')
    expect(() => nextDaily('23:00', 'Not/AZone', new Date())).toThrow()
  })

  test('compares equal jobs as matching and names each differing field', () => {
    const now = new Date('2026-11-14T12:00:00Z')
    const job = (at: string, zone?: string) => ({ file: 'x', argumentLane: 'night', folder: '/f', recurrence: [{ kind: 'daily' as const, at }], zone })
    expect(compareJobs('night', job('23:00'), job('23:00'), 'UTC', now)).toEqual([])
    expect(compareJobs('night', job('23:00', 'UTC'), job('23:00'), 'UTC', now)).toEqual([])
    expect(compareJobs('night', job('23:00', 'Asia/Tokyo'), job('23:00'), 'UTC', now).map(item => item.field)).toEqual(['timezone', 'next-due'])
    expect(compareJobs('night', job('22:00'), job('23:00'), 'UTC', now).map(item => item.field)).toEqual(['recurrence', 'next-due'])
    const weekly = { ...job('23:00'), recurrence: [{ kind: 'other' as const, raw: 'OnCalendar=Mon 23:00' }] }
    expect(compareJobs('night', weekly, job('23:00'), 'UTC', now).map(item => item.field)).toEqual(['recurrence', 'next-due'])
  })
})

test.skipIf(process.getuid?.() === 0)('lane on refuses an unreadable scheduler directory before saving the lane on', async () => {
  const s = await scenario()
  try {
    await s.writeLegacy(s.scheduler, legacyFiles(s.config.folder, 'night', {}))
    await chmod(s.scheduler, 0o300)
    const refused = s.invoke(['lane', 'on', 'night', '--folder', s.config.folder], { POSITRONIC_STUB_ALLOW: '1' })
    expect(refused.status, refused.stderr).toBe(1)
    expect(refused.stderr).toContain('EACCES')
    const saved = JSON.parse(await readFile(join(s.config.folder, 'positronic.config.json'), 'utf8')) as { lanes: { on: boolean }[] }
    expect(saved.lanes[0]?.on).toBe(false)
    expect(mutates(await s.calls())).toBe(false)
  } finally {
    await chmod(s.scheduler, 0o755)
    await rm(s.home, { recursive: true, force: true })
  }
})
