import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

import { absPath, dollars, instant, mins, paneId, taskId } from '@positronic/deciding'
import { exitCode } from '../../daemon/src/exit-code.js'
import { boot } from '../../daemon/src/main.js'
import { questions, readConfig, writeConfig } from '../src/install-config.js'
import { nextFreeRunId, windowedRun } from '../src/windowed-run.js'

describe('nextFreeRunId', () => {
  it('keeps the window id while it is free, then counts up from 2', () => {
    expect(nextFreeRunId('2026-12-06-night', new Set())).toBe('2026-12-06-night')
    expect(nextFreeRunId('2026-12-06-night', new Set(['2026-12-06-night']))).toBe('2026-12-06-night-2')
    expect(nextFreeRunId('2026-12-06-night', new Set(['2026-12-06-night', '2026-12-06-night-2']))).toBe('2026-12-06-night-3')
  })
})

const scratch = async (until = '08:00', refill = false) => {
  const root = await mkdtemp(join(tmpdir(), 'positronic-fresh-run-'))
  const home = join(root, 'home'), folder = join(root, 'instance'), state = join(root, 'state')
  await Promise.all([mkdir(home), mkdir(folder)])
  const answers = ['nova', folder, 'codex', '', '']
  const written = await questions(async () => answers.shift()!, home)
  written.lanes.push({ name: 'night', at: '23:00', until, on: true, refill })
  await writeConfig(written)
  const config = await readConfig(folder)
  const lane = config.lanes.find((candidate) => candidate.name === 'night')!
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: state, XDG_CONFIG_HOME: join(root, 'config'), XDG_DATA_HOME: join(root, 'data') }
  const daemon = {
    probeHarness: async () => {},
    sendPrompt: async () => {},
    reportBack: { resolver: { resolve: () => null }, deliver: async () => {} },
  }
  const runs = join(state, 'positronic', 'nova', 'runs')
  return { root, folder, config, lane, env, daemon, runs }
}

describe('schedule run --fresh', () => {
  const NOW = new Date(2026, 11, 6, 23, 30).getTime()

  it('starts a second run beside a stopped one, under the next free id', async () => {
    const s = await scratch()
    try {
      const first = await boot(['--config', s.folder, '--lane', 'night'], s.env, { ...s.daemon, now: () => NOW })
      if ('kind' in first) throw new Error('the first run did not start')
      await first.close()
      const stopped = new AbortController()
      let clockReads = 0
      const result = await windowedRun(s.config, s.lane, {
        fresh: true, env: s.env, signal: stopped.signal, daemon: s.daemon,
        // Let window selection complete, then stop once boot reads the clock.
        now: () => { if (++clockReads === 2) stopped.abort('SIGTERM'); return NOW },
      })

      expect(result).toMatchObject({ code: 3, stdout: expect.stringContaining('SIGTERM') })
      expect((await readdir(s.runs)).sort()).toEqual(['2026-12-06-night', '2026-12-06-night-2'])
    } finally {
      await rm(s.root, { recursive: true, force: true })
    }
  })

  it('refuses while the window run is live, and stops nothing', async () => {
    const s = await scratch()
    try {
      const live = await boot(['--config', s.folder, '--lane', 'night'], s.env, { ...s.daemon, now: () => NOW })
      if ('kind' in live) throw new Error('the first run did not start')
      try {
        await expect(windowedRun(s.config, s.lane, { fresh: true, env: s.env, now: () => NOW, daemon: s.daemon })).rejects.toThrow()
        expect(await readdir(s.runs)).toEqual(['2026-12-06-night'])
        expect(await readdir(join(s.root, 'state', 'positronic', 'nova', 'control')).catch(() => [])).toEqual([])
      } finally {
        await live.close()
      }
    } finally {
      await rm(s.root, { recursive: true, force: true })
    }
  })
})

describe('schedule run at the next window', () => {
  it.each([
    { day: false, scenario: "closes last night's dead run, then starts tonight's" },
    { day: false, early: true, scenario: "starts tonight early after closing a run past its cutoff" },
    { day: true, scenario: 'a stale run does not block the night from taking over' },
  ])('$scenario', async ({ day, early = false }) => {
    const s = await scratch('07:00', true)
    const at = (hour: number) => new Date(2026, 11, 7, hour).getTime()
    const stop = new AbortController()
    let closeDay: (() => Promise<void>) | undefined
    try {
      s.config.lanes.push({ name: 'day', at: '08:00', on: true })
      await writeConfig(s.config)
      const first = await boot(['--config', s.folder, '--lane', 'night'], s.env, { ...s.daemon, now: () => at(3) })
      if ('kind' in first) throw new Error('the first run did not start')
      await first.close()
      if (day) {
        const live = await boot(['--config', s.folder, '--lane', 'day'], s.env, { ...s.daemon, now: () => at(8) })
        if ('kind' in live) throw new Error('the day run did not start')
        closeDay = () => live.close()
      }
      const sleep = async () => {
        const control = join(s.runs, '..', 'control')
        const files = await readdir(control)
        expect(files).toHaveLength(1)
        expect(JSON.parse(await readFile(join(control, files[0]!), 'utf8'))).toMatchObject({
          verb: 'stop', runId: '2026-12-07-day',
        })
        await closeDay?.()
        closeDay = undefined
      }
      const result = await windowedRun(s.config, s.lane, {
        early, env: s.env, now: () => at(early ? 22 : 23), signal: stop.signal, daemon: { ...s.daemon, sleep },
        checkRelease: async () => {
          expect(await readFile(join(s.runs, first.run, 'log.jsonl'), 'utf8')).toContain('"kind":"run.ended"')
          return { release: async () => stop.abort() }
        },
      })
      expect(result.stdout).toContain('2026-12-07-night')
      expect(result.code).toBe(exitCode.killed)
      expect(await readFile(join(s.runs, '2026-12-07-night', 'log.jsonl'), 'utf8')).toContain('"kind":"run.started"')
      expect(closeDay).toBeUndefined()
    } finally {
      await closeDay?.()
      await rm(s.root, { recursive: true, force: true })
    }
  })
})

describe('scheduled lane deadline', () => {
  it('gives a lane with a stop time its deadline without refill', async () => {
    const s = await scratch('07:00')
    delete s.lane.refill
    await writeConfig(s.config)
    const at = (minute: number) => new Date(2026, 11, 7, 7, minute).getTime()
    let now = at(-10)
    const sent = vi.fn<(name: string, text: string) => Promise<void>>().mockResolvedValue(undefined)
    try {
      const session = await boot(['--config', s.folder, '--lane', 'night'], s.env, {
        ...s.daemon, now: () => now, sendPrompt: sent, herdrRun: () => '{"result":{}}',
      })
      if ('kind' in session) throw new Error('the run did not start')
      try {
        const task = { id: taskId('overnight-row'), budget: dollars(1), minutes: mins(60), lock: null, brief: 'Finish the row.', cwd: absPath(s.folder) }
        const common = { at: instant(now), origin: { kind: 'schedule' } as const, causedBy: null }
        await session.log.append({ ...common, kind: 'queue.loaded', tasks: [task] })
        await session.log.append({ ...common, kind: 'task.started', task: task.id, pane: paneId('pane-1'), model: null, effort: null })
        const tick = async (minute: number) => {
          now = at(minute)
          await session.dispatch(await session.nextDecision())
        }
        await tick(0)
        expect(sent).toHaveBeenCalledWith(task.id, expect.stringContaining(new Date(at(30)).toISOString()))
        await tick(1)
        expect((await session.log.events()).some(e => e.kind === 'run.ended')).toBe(false)
        await tick(30)
        expect(sent.mock.calls.filter(([, text]) => text.includes('Wrap up now'))).toHaveLength(1)
        expect(await session.log.events()).toContainEqual(expect.objectContaining({ kind: 'run.ended', at: at(30) }))
      } finally {
        await session.close()
      }
    } finally {
      await rm(s.root, { recursive: true, force: true })
    }
  })
})

describe('schedule run after the window closes', () => {
  it.each([
    { early: false, late: false },
    { early: true, late: false },
    { early: false, late: true, named: 'recovery-run' },
  ])('resumes the overnight run (early: $early, after cutoff: $late)', async ({ early, late, named }) => {
    const s = await scratch('07:00', true)
    const at = (minute: number) => new Date(2026, 11, 7, 7, minute).getTime()
    let now = at(-10)
    const sent = vi.fn<(name: string, text: string) => Promise<void>>().mockResolvedValue(undefined)
    const daemon = {
      ...s.daemon, now: () => now, sendPrompt: sent,
      hasTaskPane: async () => true,
      observePane: async () => ({ kind: 'open' as const, screen: '' }),
      herdrRun: () => '{"result":{}}',
    }
    const stop = new AbortController()
    let resumed: ReturnType<typeof windowedRun> | undefined
    try {
      const first = named === undefined
        ? await boot(['--config', s.folder, '--lane', 'night'], s.env, daemon)
        : await boot(['--config', s.folder, '--lane', 'night', '--run', named], s.env, daemon)
      if ('kind' in first) throw new Error('the first run did not start')
      const run = first.run
      const task = { id: taskId('overnight-row'), budget: dollars(1), minutes: mins(60), lock: null, brief: 'Finish the row.', cwd: absPath(s.folder) }
      const common = { at: instant(now), origin: { kind: 'schedule' } as const, causedBy: null }
      try {
        await first.log.append({ ...common, kind: 'queue.loaded', tasks: [task] })
        await first.log.append({ ...common, kind: 'task.started', task: task.id, pane: paneId('pane-1'), model: null, effort: null })
      } finally {
        await first.close()
      }

      now = at(late ? 31 : 5)
      const readLog = () => readFile(join(s.runs, run, 'log.jsonl'), 'utf8')
      const checkRelease = vi.fn()
      resumed = windowedRun(s.config, s.lane, { early, env: s.env, now: () => now, signal: stop.signal, daemon, checkRelease })
      if (!late) {
        await Promise.race([
          resumed.then((result) => { throw new Error(result.stdout.trim()) }),
          vi.waitFor(async () => expect(await readLog()).toContain('"kind":"task.wrap_up_asked"'), { timeout: 5_000 }),
        ])
        expect(sent).toHaveBeenCalledWith(task.id, expect.stringContaining(new Date(at(30)).toISOString()))
        expect(await readLog()).not.toContain('"kind":"run.ended"')
        const joined = await windowedRun(s.config, s.lane, { early, env: s.env, now: () => now, daemon })
        expect(joined.stdout).toContain(`Lane night already runs as ${run} under pid`)
        now = at(30)
      }
      await expect(resumed).resolves.toEqual({ code: exitCode.unfinished, stdout: `Lane night run ${run} ended (unfinished).\n` })
      expect(checkRelease).not.toHaveBeenCalled()
      const warnings = sent.mock.calls.filter(([name, text]) => name === task.id && text.includes('Wrap up now'))
      expect(warnings).toHaveLength(late ? 0 : 1)
      expect(await readdir(s.runs)).toEqual([run])
      const log = await readLog()
      expect(log).toContain('"why":"deadline"')
      expect(log).toContain('"kind":"recap.published"')
      expect(log).toContain('"kind":"run.ended"')
      expect(await readFile(join(s.runs, '..', 'recaps', `${run}.json`), 'utf8')).toContain(task.id)
    } finally {
      stop.abort()
      await resumed?.catch(() => undefined)
      await rm(s.root, { recursive: true, force: true })
    }
  })
})

describe('schedule run over a run whose cutoff was moved past this window', () => {
  const at = (day: number, hour: number) => new Date(2026, 11, day, hour).getTime()

  /** A night run that died at 03:00, after `run until` had moved its cutoff to 02:00 the next night. */
  const extended = async () => {
    const s = await scratch('07:00', true)
    const first = await boot(['--config', s.folder, '--lane', 'night'], s.env, { ...s.daemon, now: () => at(7, 3) })
    if ('kind' in first) throw new Error('the first run did not start')
    const control = join(s.runs, '..', 'control')
    await mkdir(control, { recursive: true })
    await writeFile(join(control, 'until.json'), JSON.stringify({
      kind: 'run-until', runId: first.run, until: new Date(at(8, 2)).toISOString(), origin: { kind: 'human', via: 'cli' },
    }))
    await first.readInputs()
    expect(first.state.deadline).toBe(at(8, 2))
    await first.close()
    return { s, control, log: join(s.runs, first.run, 'log.jsonl') }
  }

  it('does not stop another lane for it', async () => {
    const { s, control } = await extended()
    const stop = new AbortController()
    let closeDay: (() => Promise<void>) | undefined
    try {
      s.config.lanes.push({ name: 'day', at: '08:00', on: true })
      await writeConfig(s.config)
      const live = await boot(['--config', s.folder, '--lane', 'day'], s.env, { ...s.daemon, now: () => at(7, 8) })
      if ('kind' in live) throw new Error('the day run did not start')
      closeDay = () => live.close()
      let stopsAsked = 0
      // A wait here is boot waiting for the day run it told to stop. End the attempt rather than wait it out.
      const sleep = async () => { stopsAsked += 1; stop.abort(); await closeDay?.(); closeDay = undefined }
      await windowedRun(s.config, s.lane, {
        env: s.env, now: () => at(7, 23), signal: stop.signal, daemon: { ...s.daemon, sleep },
      }).catch(() => {})
      expect(stopsAsked).toBe(0)
      const commands = await Promise.all((await readdir(control)).map((name) => readFile(join(control, name), 'utf8')))
      expect(commands.filter((text) => text.includes('"stop"'))).toEqual([])
    } finally {
      await closeDay?.()
      await rm(s.root, { recursive: true, force: true })
    }
  })

  it('still starts tonight once that run ends inside the window', async () => {
    const { s, log } = await extended()
    const stop = new AbortController()
    let time = at(7, 23)
    let ended: string | undefined
    try {
      await windowedRun(s.config, s.lane, {
        env: s.env, now: () => time, signal: stop.signal,
        // The resumed run's first prompt: from here its cutoff has passed, with four hours of tonight left.
        daemon: { ...s.daemon, sendPrompt: async () => { time = at(8, 3) } },
        checkRelease: async () => {
          ended = await readFile(log, 'utf8')
          return { release: async () => stop.abort() }
        },
      })
      expect(ended).toContain('"kind":"run.ended"')
    } finally {
      await rm(s.root, { recursive: true, force: true })
    }
  }, 30_000)
})
