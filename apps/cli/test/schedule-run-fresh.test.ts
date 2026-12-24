import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

import { absPath, dollars, instant, mins, paneId, taskId } from '@positronic/deciding'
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
      stopped.abort()

      await windowedRun(s.config, s.lane, { fresh: true, env: s.env, now: () => NOW, signal: stopped.signal, daemon: s.daemon })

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
    let resumed: Promise<string> | undefined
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
          resumed.then((result) => { throw new Error(result.trim()) }),
          vi.waitFor(async () => expect(await readLog()).toContain('"kind":"task.wrap_up_asked"'), { timeout: 5_000 }),
        ])
        expect(sent).toHaveBeenCalledWith(task.id, expect.stringContaining(new Date(at(30)).toISOString()))
        expect(await readLog()).not.toContain('"kind":"run.ended"')
        const joined = await windowedRun(s.config, s.lane, { early, env: s.env, now: () => now, daemon })
        expect(joined).toContain(`Lane night already runs as ${run} under pid`)
        now = at(30)
      }
      await expect(resumed).resolves.toBe(`Lane night run ${run} ended.\n`)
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
