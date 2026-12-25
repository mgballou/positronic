import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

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

describe('schedule run --fresh', () => {
  const NOW = new Date(2026, 11, 6, 23, 30).getTime()

  const scratch = async () => {
    const root = await mkdtemp(join(tmpdir(), 'positronic-fresh-run-'))
    const home = join(root, 'home'), folder = join(root, 'instance'), state = join(root, 'state')
    await Promise.all([mkdir(home), mkdir(folder)])
    const answers = ['nova', folder, 'codex', '', '']
    const written = await questions(async () => answers.shift()!, home)
    written.lanes.push({ name: 'night', at: '23:00', until: '08:00', on: true })
    await writeConfig(written)
    const config = await readConfig(folder)
    const lane = config.lanes.find((candidate) => candidate.name === 'night')!
    const env = { ...process.env, HOME: home, XDG_STATE_HOME: state }
    const daemon = {
      probeHarness: async () => {},
      sendPrompt: async () => {},
      reportBack: { resolver: { resolve: () => null }, deliver: async () => {} },
    }
    const runs = join(state, 'positronic', 'nova', 'runs')
    return { root, folder, config, lane, env, daemon, runs }
  }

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
