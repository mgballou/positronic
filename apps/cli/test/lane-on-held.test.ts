import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, test } from 'vitest'
import { questions } from '../src/install-config.js'
import { STAGED_DIRECTORY } from '../src/schedule-stage.js'
import { jobDirectory } from '../src/scheduler-files.js'

// `positronic lane on` must never leave a lane with no dispatcher or with two.
// Every case runs the real `bin.ts` against stub systemctl, launchctl, loginctl and herdr tools.

const platform = process.platform === 'darwin' ? 'darwin' : 'linux'
const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const legacyId = 'dev.assistant-core.codex'

function legacyFiles(folder: string, lane: string, time: string): Record<string, string> {
  const [hour, minute] = time.split(':').map(Number) as [number, number]
  const id = `${legacyId}.${lane}`
  if (platform === 'darwin') return { [`${id}.plist`]: `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>Label</key><string>${id}</string><key>ProgramArguments</key><array><string>/usr/bin/node</string><string>/legacy/cli.mjs</string><string>wake</string><string>--lane</string><string>${lane}</string></array><key>WorkingDirectory</key><string>${folder}</string><key>StartCalendarInterval</key><dict><key>Hour</key><integer>${hour}</integer><key>Minute</key><integer>${minute}</integer></dict></dict></plist>\n` }
  return {
    [`${id}.timer`]: `[Unit]\nDescription=assistant-core ${lane}\n[Timer]\nOnCalendar=*-*-* ${time}:00\nPersistent=true\n[Install]\nWantedBy=timers.target\n`,
    [`${id}.service`]: `[Unit]\nDescription=assistant-core ${lane}\n[Service]\nType=oneshot\nWorkingDirectory=${folder}\nExecStart=/usr/bin/node /legacy/cli.mjs wake --folder ${folder} --lane ${lane}\n`,
  }
}

/**
 * One stub for every service-manager tool. The legacy job is active until something disables it; the
 * Positronic job is active from its enable until its stop. A start that would run both jobs at once
 * writes `BOTH ACTIVE` to the log and fails.
 *
 * POSITRONIC_STUB_PANE: `down` never answers the run pane; `once` answers the first ask only.
 * POSITRONIC_STUB_FAIL_ENABLE_ONCE: the first Positronic start fails and every later one succeeds.
 */
const stubScript = [
  '#!/bin/sh',
  'printf \'%s\\n\' "$(basename "$0") $*" >> "$POSITRONIC_STUB_LOG"',
  'legacy_active() { [ "$POSITRONIC_LEGACY" = active ] && [ ! -e "$POSITRONIC_STUB_FENCED" ]; }',
  'case " $* " in *" is-enabled "*) code=1 ;; *" print "*) code=113 ;; *) code=3 ;; esac',
  'case " $* " in *dev.positronic.*) case " $* " in *" is-active "*|*" is-enabled "*|*" print "*)',
  '  if [ -e "$POSITRONIC_STUB_RUNNING" ]; then exit 0; fi; echo \'Unit not loaded\' >&2; exit $code ;; esac ;; esac',
  'case " $* " in *" is-active "*|*" is-enabled "*|*" print "*)',
  '  if legacy_active; then exit 0; fi',
  '  echo \'Unit not loaded\' >&2; exit $code ;;',
  'esac',
  'case " $* " in',
  '  *" agent get "*)',
  '    case "$POSITRONIC_STUB_PANE" in',
  '      down) echo \'no such pane\' >&2; exit 1 ;;',
  '      once) if [ -e "$POSITRONIC_STUB_PANE_ASKED" ]; then echo \'no such pane\' >&2; exit 1; fi; : > "$POSITRONIC_STUB_PANE_ASKED" ;;',
  '    esac',
  '    echo \'{"result":{"agent":{"interactive_ready":true,"agent_status":"idle"}}}\'; exit 0 ;;',
  '  *dev.assistant-core.*) case " $* " in',
  '    *" disable "*|*" stop "*|*" bootout "*) : > "$POSITRONIC_STUB_FENCED" ;;',
  '    *" enable "*|*" bootstrap "*) if [ -e "$POSITRONIC_STUB_RUNNING" ]; then echo "BOTH ACTIVE" >> "$POSITRONIC_STUB_LOG"; exit 1; fi; rm -f "$POSITRONIC_STUB_FENCED" ;; esac; exit 0 ;;',
  '  *dev.positronic.*) case " $* " in',
  '    *" enable "*|*" bootstrap "*) if legacy_active; then echo "BOTH ACTIVE" >> "$POSITRONIC_STUB_LOG"; exit 1; fi',
  '      if [ "$POSITRONIC_STUB_FAIL_ENABLE_ONCE" = 1 ] && [ ! -e "$POSITRONIC_STUB_FAILED" ]; then : > "$POSITRONIC_STUB_FAILED"; echo \'enable failed\' >&2; exit 1; fi',
  '      : > "$POSITRONIC_STUB_RUNNING" ;;',
  '    *" disable "*|*" stop "*|*" bootout "*) rm -f "$POSITRONIC_STUB_RUNNING" ;; esac; exit 0 ;;',
  'esac',
  'exit 0',
  '',
].join('\n')

async function scenario(lanes: string, alreadyOn: string[] = []) {
  const home = await mkdtemp(join(tmpdir(), 'positronic-held-'))
  const tools = join(home, 'tools')
  const log = join(home, 'tool-calls.log')
  const answers = ['nova', join(home, 'instance'), 'codex', '', lanes]
  const config = await questions(async () => answers.shift()!, home)
  for (const lane of config.lanes) lane.on = alreadyOn.includes(lane.name)
  config.runtime = join(home, 'positronic.mjs')
  await mkdir(config.folder, { recursive: true })
  await writeFile(join(config.folder, 'positronic.config.json'), `${JSON.stringify(config, null, 2)}\n`)
  await mkdir(tools, { recursive: true })
  for (const name of ['systemctl', 'launchctl', 'loginctl', 'herdr']) {
    await writeFile(join(tools, name), stubScript)
    await chmod(join(tools, name), 0o755)
  }
  const scheduler = jobDirectory(home, platform)
  await mkdir(scheduler, { recursive: true })
  for (const lane of config.lanes) for (const [file, body] of Object.entries(legacyFiles(config.folder, lane.name, lane.at))) await writeFile(join(scheduler, file), body)
  const invoke = (args: string[], env: Record<string, string> = {}) => spawnSync(process.execPath, ['--import', 'tsx', join(repo, 'apps/cli/src/bin.ts'), ...args], {
    cwd: repo, encoding: 'utf8', timeout: 30_000,
    env: { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, 'xdg/config'), XDG_DATA_HOME: join(home, 'xdg/data'), XDG_STATE_HOME: join(home, 'xdg/state'), PATH: `${tools}:${process.env['PATH'] ?? ''}`, POSITRONIC_STUB_LOG: log, POSITRONIC_STUB_FENCED: join(home, 'legacy-fenced'), POSITRONIC_STUB_RUNNING: join(home, 'positronic-running'), POSITRONIC_STUB_PANE_ASKED: join(home, 'pane-asked'), POSITRONIC_STUB_FAILED: join(home, 'start-failed'), POSITRONIC_LEGACY: 'active', ...env },
  })
  const calls = async (): Promise<string[]> => (await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean)
  const saved = async () => (JSON.parse(await readFile(join(config.folder, 'positronic.config.json'), 'utf8')) as { lanes: { name: string; on: boolean }[] }).lanes
  const record = async (lane: string) => JSON.parse(await readFile(join(scheduler, STAGED_DIRECTORY, `handover-${lane}.json`), 'utf8').catch(() => 'null')) as { state: string } | null
  const positronicFiles = async () => (await readdir(scheduler)).filter(file => file.startsWith('dev.positronic.'))
  const running = async () => readFile(join(home, 'positronic-running')).then(() => true, () => false)
  const lane = (action: string, name: string, env: Record<string, string> = {}) => invoke(['lane', action, name, '--folder', config.folder], env)
  const staged = invoke(['schedule', 'stage', '--folder', config.folder])
  return { home, config, scheduler, invoke, calls, saved, record, positronicFiles, running, lane, staged }
}

const fenceCall = /(disable|stop|bootout).*dev\.assistant-core\./
const restoreCall = / (enable|bootstrap) .*dev\.assistant-core\./
const startCall = / (enable|bootstrap) .*dev\.positronic\./
const first = (calls: readonly string[], pattern: RegExp): number => calls.findIndex(call => pattern.test(call))

describe('lane on with a run pane that does not answer', () => {
  test('refuses, leaves the legacy job running and the lane off, and records no handover', async () => {
    const s = await scenario('night@23:00-07:00')
    try {
      expect(s.staged.status, s.staged.stderr + s.staged.stdout).toBe(0)
      const refused = s.lane('on', 'night', { POSITRONIC_STUB_PANE: 'down' })
      expect(refused.status).toBe(1)
      expect(refused.stderr).toContain('Run pane has not answered')
      expect(refused.stderr).toContain('left running')
      expect((await s.saved())[0]!.on).toBe(false)
      const calls = await s.calls()
      expect(first(calls, fenceCall), calls.join('\n')).toBe(-1)
      expect(first(calls, startCall)).toBe(-1)
      expect(calls).not.toContain('BOTH ACTIVE')
      expect(await s.positronicFiles()).toEqual([])
      expect((await s.record('night'))?.state).not.toBe('handed-over')
    } finally { await rm(s.home, { recursive: true, force: true }) }
  }, 90_000)

  test('restores the legacy job, and never says handed-over, when the pane stops answering after the first check', async () => {
    const s = await scenario('night@23:00-07:00')
    try {
      expect(s.staged.status, s.staged.stderr + s.staged.stdout).toBe(0)
      const failed = s.lane('on', 'night', { POSITRONIC_STUB_PANE: 'once' })
      expect(failed.status).toBe(1)
      expect(failed.stderr).toContain('Lane jobs held')
      expect(failed.stderr).toContain(`repeat '${s.config.runtime}' lane on night --folder '${s.config.folder}'`)
      expect(failed.stderr).toContain('Legacy job restored')
      expect((await s.saved())[0]!.on).toBe(false)
      const calls = await s.calls()
      const fenced = first(calls, fenceCall)
      expect(fenced, calls.join('\n')).toBeGreaterThanOrEqual(0)
      expect(first(calls, restoreCall)).toBeGreaterThan(fenced)
      expect(calls).not.toContain('BOTH ACTIVE')
      expect(await s.positronicFiles()).toEqual([])
      expect((await s.record('night'))?.state).toBe('restored')
    } finally { await rm(s.home, { recursive: true, force: true }) }
  }, 90_000)

  test('a lane with no legacy job keeps the held exit: nothing was stopped, so no dispatcher is lost', async () => {
    const s = await scenario('night@23:00-07:00')
    try {
      expect(s.staged.status).toBe(0)
      const still = s.lane('on', 'night', { POSITRONIC_STUB_PANE: 'down', POSITRONIC_LEGACY: 'inactive' })
      expect(still.status, still.stderr).toBe(0)
      expect(still.stdout).toContain('Lane jobs held')
      expect(first(await s.calls(), fenceCall)).toBe(-1)
    } finally { await rm(s.home, { recursive: true, force: true }) }
  }, 90_000)
})

describe('lane on for a lane that is already on', () => {
  test('a first Positronic start that fails and a second that would work never shows both jobs active', async () => {
    const s = await scenario('night@23:00-07:00', ['night'])
    try {
      expect(s.staged.status, s.staged.stderr + s.staged.stdout).toBe(0)
      const failed = s.lane('on', 'night', { POSITRONIC_STUB_FAIL_ENABLE_ONCE: '1' })
      expect(failed.status).toBe(1)
      expect(failed.stderr).toContain('enable failed')
      expect(failed.stderr).toContain('Legacy job restored')
      const calls = await s.calls()
      expect(calls).not.toContain('BOTH ACTIVE')
      // One Positronic start was tried; the undo set the lane off, so it made no second.
      expect(calls.filter(call => startCall.test(call))).toHaveLength(1)
      expect(first(calls, restoreCall)).toBeGreaterThan(first(calls, fenceCall))
      expect(await s.running()).toBe(false)
      expect((await s.saved())[0]!.on).toBe(false)
      expect(await s.positronicFiles()).toEqual([])
      expect((await s.record('night'))?.state).toBe('restored')
    } finally { await rm(s.home, { recursive: true, force: true }) }
  }, 90_000)
})

describe('lane rollback with a run pane that does not answer', () => {
  test('hands the lane back, then shows held and exits non-zero because another lane lost its dispatcher', async () => {
    const s = await scenario('night@23:00-07:00,morning@07:00-10:00')
    try {
      expect(s.staged.status, s.staged.stderr + s.staged.stdout).toBe(0)
      const night = s.lane('on', 'night')
      expect(night.status, night.stderr).toBe(0)
      expect((await s.record('night'))?.state).toBe('handed-over')
      // Another lane is on in Positronic. Its job is what a silent run pane holds.
      const config = JSON.parse(await readFile(join(s.config.folder, 'positronic.config.json'), 'utf8')) as { lanes: { name: string; on: boolean }[] }
      config.lanes.find(lane => lane.name === 'morning')!.on = true
      await writeFile(join(s.config.folder, 'positronic.config.json'), `${JSON.stringify(config, null, 2)}\n`)
      const mark = (await s.calls()).length

      const done = s.lane('rollback', 'night', { POSITRONIC_STUB_PANE: 'down' })
      expect(done.status).toBe(1)
      expect(done.stderr).toContain('Lane night rolled back')
      expect(done.stderr).toContain('Lane jobs held')
      expect(done.stderr).toContain('no dispatcher runs them (morning)')
      const calls = (await s.calls()).slice(mark)
      expect(first(calls, restoreCall), calls.join('\n')).toBeGreaterThanOrEqual(0)
      expect(calls).not.toContain('BOTH ACTIVE')
      expect((await s.record('night'))?.state).toBe('rolled-back')
    } finally { await rm(s.home, { recursive: true, force: true }) }
  }, 120_000)

  test('exits 0 when the pane answers', async () => {
    const s = await scenario('night@23:00-07:00')
    try {
      expect(s.staged.status, s.staged.stderr + s.staged.stdout).toBe(0)
      expect(s.lane('on', 'night').status).toBe(0)
      const done = s.lane('rollback', 'night')
      expect(done.status, done.stderr).toBe(0)
      expect(done.stdout).toContain('Lane night rolled back')
    } finally { await rm(s.home, { recursive: true, force: true }) }
  }, 120_000)
})
