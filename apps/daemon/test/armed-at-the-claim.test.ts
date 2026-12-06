/**
 * **An override armed ahead is on when the run claims**.
 *
 * Each case drives the real CLI entry (`run` in `apps/cli/src/control.ts`, which
 * `positronic override-week` calls) and the real daemon `boot` over real files
 * in a scratch HOME and XDG state folder. Only the clock is fixed, so the run
 * id names a known night.
 */

import { mkdir, mkdtemp, readdir, readFile, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { claudePoolPercent } from '../../../packages/deciding/src/decide.js'
import type { Event } from '../../../packages/deciding/src/index.js'
import { instant, paneId, percent } from '../../../packages/deciding/src/primitives.js'
import { machineLocks } from '../../../packages/locks/src/index.js'
import { run as control, liveLaneHolder } from '../../cli/src/control.js'
import type { LaneHolder } from '../../cli/src/control.js'
import { questions, writeConfig } from '../../cli/src/install-config.js'
import { week } from '../../cli/src/week-command.js'
import { applyInputs } from '../src/inputs.js'
import { boot } from '../src/main.js'

type Box = { scratch: string; home: string; folder: string; state: string }
const box: Box = { scratch: '', home: '', folder: '', state: '' }

beforeEach(async () => {
  box.scratch = await mkdtemp(join(tmpdir(), 'positronic-armed-claim-'))
  box.home = join(box.scratch, 'home')
  box.folder = join(box.scratch, 'instance')
  box.state = join(box.scratch, 'state')
  await mkdir(box.home)
  await mkdir(box.folder)
  const answers = ['nova', box.folder, 'codex', '', '']
  const config = await questions(async () => answers.shift()!, box.home)
  config.lanes.push({ name: 'night', at: '23:00', until: '08:00', on: true })
  config.lanes.push({ name: 'noon', at: '12:00', until: '14:00', on: true })
  await writeConfig(config)
})
afterEach(async () => {
  await rm(box.scratch, { recursive: true, force: true })
})

const env = (): Record<string, string> => ({ HOME: box.home, XDG_STATE_HOME: box.state, POSITRONIC_INSTANCE: 'nova' })
const instanceState = (): string => join(box.state, 'positronic', 'nova')
const armedFolder = (): string => join(instanceState(), 'armed')
const locks = (dead = false) => machineLocks({
  instance: 'nova',
  root: join(box.state, 'positronic', 'machine', 'locks'),
  ...(dead ? { probe: { alive: () => false, startedAt: () => null } } : {}),
})

/** 16 November 2026, 20:38 local: the night lane's run is `2026-11-16-night`. */
const EVENING = new Date(2026, 10, 16, 20, 38).getTime()
/** The afternoon before, when a person arms tonight. */
const AFTERNOON = new Date(2026, 10, 16, 15, 0).getTime()

const bootAt = async (at: number, lane = 'night', extra: readonly string[] = [], dead = false) => {
  const session = await boot(['--config', box.folder, '--lane', lane, ...extra], env(), { locks: locks(dead), now: () => at })
  if ('kind' in session) throw new Error('boot unexpectedly returned already')
  return session
}

/** Each line as the log holds it, without the ids and times that differ between runs. */
const shape = (events: readonly Event[]) => events.map((event) =>
  Object.fromEntries(Object.entries(event).filter(([key]) => key !== 'id' && key !== 'at' && key !== 'causedBy')))

const archived = async (group: string): Promise<string[]> =>
  readdir(join(armedFolder(), 'archive', group)).catch(() => [])

describe('with no override', () => {
  it('claims exactly as before: no override line, and the cap stays on', async () => {
    const plain = await bootAt(EVENING)
    const plainShape = shape(await plain.log.events())
    const plainState = { weekOverride: plain.state.weekOverride, weekOverridePct: plain.state.weekOverridePct }
    await plain.close()
    expect(plainShape.map((event) => event.kind)).toEqual(['run.claimed', 'run.started', 'phase.entered'])
    expect(plainState).toEqual({ weekOverride: false, weekOverridePct: null })

    // Another lane's arming and a later night's leave this run identical.
    expect((await control(['override-week', '--lane', 'noon'], env(), () => AFTERNOON, async () => null)).code).toBe(0)
    expect((await control(['override-week', '--lane', 'night', '--for', '2026-11-17'], env(), () => AFTERNOON, async () => null)).code).toBe(0)
    await rm(join(instanceState(), 'runs'), { recursive: true, force: true })
    const again = await bootAt(EVENING)
    expect(shape(await again.log.events())).toEqual(plainShape)
    expect({ weekOverride: again.state.weekOverride, weekOverridePct: again.state.weekOverridePct }).toEqual(plainState)
    await again.close()
    expect((await readdir(armedFolder())).sort()).toEqual(['override-week-night-2026-11-17.json', 'override-week-noon-next.json'])
  })
})

describe('armed for tonight with a line', () => {
  it('logs who set it and the line before run.started, and moves the ceiling to the line', async () => {
    const armed = await control(
      ['override-week', '--lane', 'night', '--for', '2026-11-16', '--pct', '85', '--session', 'desk-1'],
      env(), () => AFTERNOON, async () => null,
    )
    expect(armed).toEqual({ code: 0, stdout: `${join(armedFolder(), 'override-week-night-2026-11-16.json')}\n`, stderr: '' })

    const session = await bootAt(EVENING)
    try {
      const events = await session.log.events()
      expect(events.map((event) => event.kind)).toEqual(['run.claimed', 'week.override_set', 'run.started', 'phase.entered'])
      const set = events[1]
      expect(set).toMatchObject({
        kind: 'week.override_set', on: true, pct: 85,
        origin: { kind: 'agent', session: 'desk-1' },
        armed: { night: '2026-11-16', at: AFTERNOON },
        causedBy: events[0]?.id,
      })
      expect(session.state.weekOverride).toBe(true)
      expect(session.state.weekOverridePct).toBe(85)

      // The ceiling: with the week at 80 the claude pool has room; at 85 it reads its ceiling.
      const withWeek = (spent: number) => ({
        ...session.state,
        week: { percent: percent(spent), from: paneId('p'), readAt: instant(EVENING), resetAt: null },
      })
      expect(claudePoolPercent(percent(10), withWeek(80), instant(EVENING), 95)).toBeLessThan(95)
      expect(claudePoolPercent(percent(10), withWeek(85), instant(EVENING), 95)).toBeGreaterThanOrEqual(95)
    } finally {
      await session.close()
    }
    expect(await archived('2026-11-16-night')).toEqual(['override-week-night-2026-11-16.json'])
    expect(await readdir(armedFolder())).toEqual(['archive'])
  })
})

describe('armed for a night that has gone', () => {
  it('logs the expiry, turns nothing on and archives the file', async () => {
    expect((await control(['override-week', '--lane', 'night', '--for', '2026-11-15'], env(), () => new Date(2026, 10, 15, 15).getTime(), async () => null)).code).toBe(0)
    const session = await bootAt(EVENING)
    try {
      const events = await session.log.events()
      expect(events.map((event) => event.kind)).toEqual(['run.claimed', 'week.override_expired', 'run.started', 'phase.entered'])
      expect(events[1]).toMatchObject({ armed: { night: '2026-11-15' }, origin: { kind: 'human', via: 'cli' } })
      expect(session.state.weekOverride).toBe(false)
    } finally {
      await session.close()
    }
    expect(await archived('2026-11-16-night')).toEqual(['override-week-night-2026-11-15.json'])
  })

  it('is refused by the CLI when no run on it is live', async () => {
    const refused = await control(['override-week', '--lane', 'night', '--for', '2026-11-15'], env(), () => AFTERNOON, async () => null)
    expect(refused.code).toBe(1)
    expect(refused.stderr).toContain('2026-11-15 has gone')
  })
})

describe("armed for the lane's next run", () => {
  it('is taken by a run started by name, which leaves a dated arming alone', async () => {
    expect((await control(['override-week', '--lane', 'night', '--via', 'chat'], env(), () => AFTERNOON, async () => null)).code).toBe(0)
    expect((await control(['override-week', '--lane', 'night', '--for', '2026-11-16', '--pct', '70'], env(), () => AFTERNOON, async () => null)).code).toBe(0)
    const probe = await bootAt(AFTERNOON, 'night', ['--run', 'probe'])
    try {
      const events = await probe.log.events()
      expect(events.map((event) => event.kind)).toEqual(['run.claimed', 'week.override_set', 'run.started', 'phase.entered'])
      expect(events[1]).toMatchObject({ on: true, armed: { night: null }, origin: { kind: 'human', via: 'chat' } })
      expect(events[1]).not.toHaveProperty('pct')
      expect(probe.state.weekOverridePct).toBeNull()
    } finally {
      await probe.close()
    }
    expect(await readdir(armedFolder())).toEqual(['archive', 'override-week-night-2026-11-16.json'])
  })

  it('is not taken by another lane', async () => {
    expect((await control(['override-week', '--lane', 'night'], env(), () => AFTERNOON, async () => null)).code).toBe(0)
    const noon = await bootAt(new Date(2026, 10, 16, 12, 5).getTime(), 'noon')
    try {
      expect((await noon.log.events()).map((event) => event.kind)).toEqual(['run.claimed', 'run.started', 'phase.entered'])
      expect(noon.state.weekOverride).toBe(false)
    } finally {
      await noon.close()
    }
    expect(await readdir(armedFolder())).toEqual(['override-week-night-next.json'])
  })
})

describe('a restart after a crash between the log line and the archive', () => {
  it('does not turn the override on a second time after a restore', async () => {
    expect((await control(['override-week', '--lane', 'night', '--for', '2026-11-16'], env(), () => AFTERNOON, async () => null)).code).toBe(0)
    const first = await bootAt(EVENING)
    // He restores the cap mid-run; then the file comes back as if the archive never happened.
    await first.log.append({ kind: 'week.override_set', on: false, at: instant(EVENING + 60_000), origin: { kind: 'human', via: 'cli' }, causedBy: null })
    await first.close()
    const name = 'override-week-night-2026-11-16.json'
    await rename(join(armedFolder(), 'archive', '2026-11-16-night', name), join(armedFolder(), name))

    const restarted = await bootAt(EVENING + 120_000, 'night', [], true)
    try {
      const sets = (await restarted.log.events()).filter((event) => event.kind === 'week.override_set')
      expect(sets.map((event) => event.kind === 'week.override_set' && event.on)).toEqual([true, false])
      expect(restarted.state.weekOverride).toBe(false)
    } finally {
      await restarted.close()
    }
    expect(await readdir(armedFolder())).toEqual(['archive'])
  })
})

describe('override-week --run --pct, sent to a live run', () => {
  it('folds the line with who sent it, and restore-week-cap clears it', async () => {
    const live = await bootAt(EVENING)
    try {
      const options = { controlDir: join(instanceState(), 'control'), sentinelsDir: join(box.scratch, 'sentinels'), now: instant(EVENING + 60_000) }
      expect((await control(['override-week', '--run', live.run, '--pct', '85', '--via', 'chat'], env(), () => EVENING)).code).toBe(0)
      const on = await applyInputs(live.log, live.state, options)
      expect(on.applied).toBe(1)
      expect(on.state.weekOverride).toBe(true)
      expect(on.state.weekOverridePct).toBe(85)
      const set = (await live.log.events()).find((event) => event.kind === 'week.override_set')
      expect(set).toMatchObject({ on: true, pct: 85, origin: { kind: 'human', via: 'chat' } })
      expect(set).not.toHaveProperty('armed')

      expect((await control(['restore-week-cap', '--run', live.run], env(), () => EVENING + 1)).code).toBe(0)
      const off = await applyInputs(live.log, on.state, { ...options, now: instant(EVENING + 120_000) })
      expect({ on: off.state.weekOverride, pct: off.state.weekOverridePct }).toEqual({ on: false, pct: null })
    } finally {
      await live.close()
    }
  })
})

describe('a run already holding the lane', () => {
  it('gets the control file, with its line, instead of an arming', async () => {
    const live = await bootAt(EVENING)
    try {
      const sent = await control(['override-week', '--lane', 'night', '--pct', '90'], env(), () => EVENING)
      expect(sent.code).toBe(0)
      const path = sent.stdout.trim()
      expect(path.startsWith(join(instanceState(), 'control'))).toBe(true)
      expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({
        kind: 'control', verb: 'override-week', origin: { kind: 'human', via: 'cli' }, runId: '2026-11-16-night', pct: 90,
      })
      expect(await readdir(armedFolder()).catch(() => [])).toEqual([])
    } finally {
      await live.close()
    }
  })

  it('restore-week-cap --lane withdraws the armings and restores the live run', async () => {
    expect((await control(['override-week', '--lane', 'night', '--for', '2026-11-17'], env(), () => AFTERNOON, async () => null)).code).toBe(0)
    const live = await bootAt(EVENING)
    try {
      const restored = await control(['restore-week-cap', '--lane', 'night'], env(), () => EVENING)
      expect(restored.code).toBe(0)
      const [withdrawn, sent] = restored.stdout.trim().split('\n')
      expect(withdrawn).toBe(`withdrawn ${join(armedFolder(), 'archive', 'withdrawn', 'override-week-night-2026-11-17.json')}`)
      expect(JSON.parse(await readFile(sent ?? '', 'utf8'))).toMatchObject({ verb: 'restore-week-cap', runId: '2026-11-16-night' })
    } finally {
      await live.close()
    }
  })
})

describe('a run that claims between the two looks', () => {
  it('gets the control file, and the arming is withdrawn so the run after it is capped', async () => {
    // The run claims after the command's first look and before its arming is written, so the claim finds
    // nothing to take. The second look sees the run; the override must reach that run and no later one.
    let live: Awaited<ReturnType<typeof bootAt>> | undefined
    let looks = 0
    const holder: LaneHolder = async (...args) => {
      looks += 1
      if (looks > 1) return liveLaneHolder(...args)
      live = await bootAt(EVENING)
      return null
    }
    try {
      const sent = await control(['override-week', '--lane', 'night'], env(), () => EVENING, holder)
      expect(sent.code, sent.stderr).toBe(0)
      expect(looks).toBe(2)
      const [withdrawn, controlPath] = sent.stdout.trim().split('\n')
      expect(withdrawn).toBe(`withdrawn ${join(armedFolder(), 'archive', 'withdrawn', 'override-week-night-next.json')}`)
      expect(JSON.parse(await readFile(controlPath ?? '', 'utf8'))).toMatchObject({ verb: 'override-week', runId: '2026-11-16-night' })
      expect(await readdir(armedFolder())).toEqual(['archive'])
    } finally {
      await live?.close()
    }
    const following = await bootAt(new Date(2026, 10, 17, 23, 5).getTime())
    try {
      expect((await following.log.events()).map((event) => event.kind)).not.toContain('week.override_set')
      expect(following.state.weekOverride).toBe(false)
    } finally {
      await following.close()
    }
  })
})

describe('positronic week --lane', () => {
  it("lists the lane's armings, and nothing for a lane with none", async () => {
    expect((await control(['override-week', '--lane', 'night', '--for', '2026-11-16', '--pct', '85', '--session', 'desk-1'], env(), () => AFTERNOON, async () => null)).code).toBe(0)
    const listed = await week(['--folder', box.folder, '--lane', 'night', '--json'], () => AFTERNOON, env())
    expect(JSON.parse(listed.stdout).armed).toEqual([
      { night: '2026-11-16', pct: 85, armedAt: new Date(AFTERNOON).toISOString(), by: 'agent desk-1' },
    ])
    const text = await week(['--folder', box.folder, '--lane', 'night'], () => AFTERNOON, env())
    expect(text.stdout).toContain(`armed: 2026-11-16 to 85% (agent desk-1, ${new Date(AFTERNOON).toISOString()})`)
    expect((await week(['--folder', box.folder, '--lane', 'noon'], () => AFTERNOON, env())).stdout).toContain('armed: none')
    expect(JSON.parse((await week(['--folder', box.folder, '--json'], () => AFTERNOON, env())).stdout)).not.toHaveProperty('armed')
  })
})
