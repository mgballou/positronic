import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, test } from 'vitest'
import { questions } from '../src/install-config.js'
import { STAGED_DIRECTORY } from '../src/schedule-stage.js'
import { jobDirectory } from '../src/scheduler-files.js'

// An adopted instance's old engine named its night units the way Positronic
// names a lane's job (`dev.positronic.<instance>.night.timer`). `lane on` took them for its own: it
// replaced both files, kept no copy, and with the run pane silent still replaced them and left the old
// timer enabled. Each case runs the real `bin.ts` against stub systemctl, launchctl, loginctl and herdr.

const platform = process.platform === 'darwin' ? 'darwin' : 'linux'
const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')

/** The old engine's own night job, under the name Positronic's job would take. */
function oldUnits(folder: string): Record<string, string> {
  const id = 'dev.positronic.nova.night'
  if (platform === 'darwin') return { [`${id}.plist`]: `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>Label</key><string>${id}</string><key>ProgramArguments</key><array><string>/usr/bin/node</string><string>/legacy/loopd.js</string></array><key>WorkingDirectory</key><string>${folder}</string><key>StartCalendarInterval</key><dict><key>Hour</key><integer>20</integer><key>Minute</key><integer>30</integer></dict></dict></plist>\n` }
  return {
    [`${id}.timer`]: '[Unit]\nDescription=old engine night\n[Timer]\nOnCalendar=*-*-* 20:30:00\nPersistent=true\n[Install]\nWantedBy=timers.target\n',
    [`${id}.service`]: `[Unit]\nDescription=old engine night\n[Service]\nType=simple\nWorkingDirectory=${folder}\nExecStartPre=/usr/bin/python3 scripts/sync_checkout.py\nExecStart=/usr/bin/node /legacy/loopd.js\nRuntimeMaxSec=14h\n`,
  }
}

/**
 * One stub for every tool. A unit is active while `$POSITRONIC_STUB_UNITS/<unit>` exists: enable and
 * bootstrap make it, disable, stop and bootout remove it. POSITRONIC_STUB_PANE=down: the run pane never answers.
 */
const stubScript = [
  '#!/bin/sh',
  'printf \'%s\\n\' "$(basename "$0") $*" >> "$POSITRONIC_STUB_LOG"',
  'for last; do :; done',
  'unit="$(basename "$last")"; unit="${unit%.plist}"',
  'case " $* " in',
  '  *" agent get "*) [ "$POSITRONIC_STUB_PANE" = down ] && { echo \'no such pane\' >&2; exit 1; }',
  '    echo \'{"result":{"agent":{"interactive_ready":true,"agent_status":"idle"}}}\'; exit 0 ;;',
  '  *" is-active "*) [ -e "$POSITRONIC_STUB_UNITS/$unit" ] && exit 0; echo \'Unit not loaded\' >&2; exit 3 ;;',
  '  *" is-enabled "*) [ -e "$POSITRONIC_STUB_UNITS/$unit" ] && exit 0; echo \'Unit not loaded\' >&2; exit 1 ;;',
  '  *" print "*) [ -e "$POSITRONIC_STUB_UNITS/$unit" ] && exit 0; echo \'Could not find service\' >&2; exit 113 ;;',
  '  *" daemon-reload "*) printf \'reloaded %s\\n\' "$(grep \'^Description=\' "$POSITRONIC_STUB_TIMER" 2>/dev/null)" >> "$POSITRONIC_STUB_LOG"; exit 0 ;;',
  '  *" enable "*|*" bootstrap "*) : > "$POSITRONIC_STUB_UNITS/$unit"; exit 0 ;;',
  '  *" disable "*|*" stop "*|*" bootout "*) rm -f "$POSITRONIC_STUB_UNITS/$unit"; exit 0 ;;',
  'esac',
  'exit 0',
  '',
].join('\n')

async function scenario() {
  const home = await mkdtemp(join(tmpdir(), 'positronic-same-named-'))
  const tools = join(home, 'tools'), units = join(home, 'units'), log = join(home, 'tool-calls.log')
  const answers = ['nova', join(home, 'instance'), 'codex', '', 'night@20:30-08:00']
  const config = await questions(async () => answers.shift()!, home)
  for (const lane of config.lanes) lane.on = false
  config.runtime = join(home, 'positronic.mjs')
  await mkdir(config.folder, { recursive: true })
  await writeFile(join(config.folder, 'positronic.config.json'), `${JSON.stringify(config, null, 2)}\n`)
  await mkdir(tools, { recursive: true })
  await mkdir(units, { recursive: true })
  for (const name of ['systemctl', 'launchctl', 'loginctl', 'herdr']) {
    await writeFile(join(tools, name), stubScript)
    await chmod(join(tools, name), 0o755)
  }
  const scheduler = jobDirectory(home, platform)
  await mkdir(scheduler, { recursive: true })
  const old = oldUnits(config.folder)
  for (const [file, body] of Object.entries(old)) {
    await writeFile(join(scheduler, file), body)
    // The old engine's job is loaded and its timer enabled, as the instance's night timer is.
    if (/\.(timer|plist)$/.test(file)) await writeFile(join(units, file.replace(/\.plist$/, '')), '')
  }
  const invoke = (args: string[], env: Record<string, string> = {}) => spawnSync(process.execPath, ['--import', 'tsx', join(repo, 'apps/cli/src/bin.ts'), ...args], {
    cwd: repo, encoding: 'utf8', timeout: 30_000,
    env: { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, 'xdg/config'), XDG_DATA_HOME: join(home, 'xdg/data'), XDG_STATE_HOME: join(home, 'xdg/state'), PATH: `${tools}:${process.env['PATH'] ?? ''}`, POSITRONIC_STUB_LOG: log, POSITRONIC_STUB_UNITS: units, POSITRONIC_STUB_TIMER: join(scheduler, 'dev.positronic.nova.night.timer'), ...env },
  })
  const calls = async (): Promise<string[]> => (await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean)
  const onDisk = async () => Object.fromEntries(await Promise.all(Object.keys(old).map(async file => [file, await readFile(join(scheduler, file), 'utf8').catch(() => null)] as const)))
  const kept = async () => Object.fromEntries(await Promise.all(Object.keys(old).map(async file => [file, await readFile(join(scheduler, STAGED_DIRECTORY, 'legacy-night', file), 'utf8').catch(() => null)] as const)))
  const record = async () => JSON.parse(await readFile(join(scheduler, STAGED_DIRECTORY, 'handover-night.json'), 'utf8').catch(() => 'null')) as { state: string; legacy: string[] } | null
  const lane = (action: string, env: Record<string, string> = {}) => invoke(['lane', action, 'night', '--folder', config.folder], env)
  const staged = invoke(['schedule', 'stage', '--folder', config.folder])
  return { home, config, old, units, calls, onDisk, kept, record, lane, staged, invoke }
}

const trigger = (old: Record<string, string>): string => Object.keys(old).find(file => /\.(timer|plist)$/.test(file))!

describe('lane on over a unit with the name of its job that Positronic did not write', () => {
  test('refuses while the run pane does not answer, and touches neither the files nor the old timer', async () => {
    const s = await scenario()
    try {
      expect(s.staged.status, s.staged.stderr + s.staged.stdout).toBe(0)
      const refused = s.lane('on', { POSITRONIC_STUB_PANE: 'down' })
      expect(refused.status, refused.stdout).toBe(1)
      expect(refused.stderr).toContain('Run pane has not answered')
      expect(refused.stderr).toContain(trigger(s.old))
      expect(await s.onDisk()).toEqual(s.old)
      expect((await s.calls()).filter(call => / (disable|stop|bootout|enable|bootstrap) /.test(call))).toEqual([])
      expect(await readdir(s.units)).toEqual([trigger(s.old).replace(/\.plist$/, '')])
    } finally { await rm(s.home, { recursive: true, force: true }) }
  }, 90_000)

  test('hands over with a kept copy, and a rollback puts the old units back byte for byte and starts them', async () => {
    const s = await scenario()
    try {
      expect(s.staged.status, s.staged.stderr + s.staged.stdout).toBe(0)
      const on = s.lane('on')
      expect(on.status, on.stderr + on.stdout).toBe(0)
      expect(await s.kept()).toEqual(s.old)
      for (const text of Object.values(await s.onDisk())) expect(text).not.toBeNull()
      expect(Object.values(await s.onDisk()).some(text => s.old[trigger(s.old)] === text)).toBe(false)
      expect(await s.record()).toMatchObject({ state: 'handed-over', legacy: expect.arrayContaining([trigger(s.old)]) })

      const mark = (await s.calls()).length
      const back = s.lane('rollback')
      expect(back.status, back.stderr + back.stdout).toBe(0)
      expect(await s.onDisk()).toEqual(s.old)
      expect((await s.record())?.state).toBe('rolled-back')
      const calls = (await s.calls()).slice(mark)
      const started = calls.findIndex(call => / (enable|bootstrap) /.test(call))
      expect(started, calls.join('\n')).toBeGreaterThanOrEqual(0)
      // systemd loads the old units it is about to start: the last reload before the start saw them on disk.
      if (platform === 'linux') expect(calls.slice(0, started).findLast(call => call.startsWith('reloaded '))).toBe('reloaded Description=old engine night')
      expect(await readdir(s.units)).toContain(trigger(s.old).replace(/\.plist$/, ''))
    } finally { await rm(s.home, { recursive: true, force: true }) }
  }, 120_000)

  test('schedule, with the lane already on, refuses to write over it and changes nothing', async () => {
    const s = await scenario()
    try {
      const config = JSON.parse(await readFile(join(s.config.folder, 'positronic.config.json'), 'utf8')) as { lanes: { on: boolean }[] }
      config.lanes[0]!.on = true
      await writeFile(join(s.config.folder, 'positronic.config.json'), `${JSON.stringify(config, null, 2)}\n`)
      const scheduled = s.invoke(['schedule', '--folder', s.config.folder])
      expect(scheduled.status, scheduled.stdout).toBe(1)
      expect(scheduled.stderr).toContain('was not written by Positronic')
      expect(scheduled.stderr).toContain(`hand the lane over with '${s.config.runtime}' lane on night --folder '${s.config.folder}', which`)
      expect(await s.onDisk()).toEqual(s.old)
    } finally { await rm(s.home, { recursive: true, force: true }) }
  }, 90_000)
})
