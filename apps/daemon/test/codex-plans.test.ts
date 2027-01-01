import { execFile } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { expect, it } from 'vitest'

import { instant } from '../../../packages/deciding/src/index.js'
import { governsFacts } from '../../../packages/deciding/src/governs.js'
import type { DaemonSession } from '../src/main.js'
import prolite from './fixtures/codex-prolite-2026-12-22.json' with { type: 'json' }
import { BUSY, limitDaemon } from './fixtures/limit-daemon.js'

const run = promisify(execFile)
const cli = fileURLToPath(new URL('../../cli/src/bin.ts', import.meta.url))
const running = (session: DaemonSession) => session.state.running.map((row) => String(row.task.id))

it('admits and paces each reported window, records a live plan change, and tells the desk once', async () => {
  const at = prolite.readAt
  const fx = await limitDaemon('codex-any-plan', {
    at: new Date(at).toISOString(),
    pools: { codex: { concurrency: 4, budget: { shape: 'window', ceilingPct: 95 } } },
  })
  let session: DaemonSession | undefined
  try {
    session = await fx.open()
    await fx.change((world) => { world.account = prolite.result; world.panes['pane-nova'] = { ...BUSY, working: false } })
    await fx.add('weekly-row', { agent: { kind: 'codex', model: 'gpt-6.3-astra', effort: 'persistent' } })
    await fx.tick(session, at)
    expect(running(session)).toEqual(['weekly-row'])
    expect(session.state.poolReadings?.['codex']).toMatchObject({ percent: 0, held: 'week' })
    const status = await run(process.execPath, ['--import', 'tsx', cli, 'status', '--folder', fx.folder], {
      env: { ...process.env, HOME: fx.home, XDG_STATE_HOME: fx.state },
    })
    expect(status.stdout).toContain('Codex (prolite): weekly window 0% spent')
    expect(status.stdout).toContain('1 banked reset, next expires')
    expect(status.stdout).not.toMatch(/five-hour|5h/)

    const { rateLimits, rateLimitResetCredits } = prolite.result
    await fx.change((world) => {
      world.account = {
        ...prolite.result,
        rateLimits: { ...rateLimits, primary: { ...rateLimits.primary, usedPercent: 70 } },
        rateLimitResetCredits: {
          availableCount: 1,
          credits: rateLimitResetCredits.credits.map((credit) => ({ ...credit, expiresAt: Math.floor(at / 1000) + 600 })),
        },
      }
    })
    await fx.add('held-row')
    await fx.tick(session, at + 60_000)
    expect(running(session)).toEqual(['weekly-row'])
    expect(session.state.poolReadings?.['codex']).toMatchObject({ held: 'day-share' })
    const why = governsFacts(session.state, instant(at + 60_000))
    expect(why).toContain("day's share")
    expect(why).not.toMatch(/five-hour|5h/)
    await session.reportBlocked()
    await session.reportBlocked()
    expect((await fx.world()).prompts.filter(({ text }) => text.includes('banked Codex usage reset'))).toHaveLength(1)

    await fx.change((world) => {
      world.account = {
        rateLimits: {
          planType: 'another-plan',
          primary: null,
          secondary: { usedPercent: 70, windowDurationMins: 300, resetsAt: Math.floor(at / 1000) + 3_600 },
        },
      }
    })
    await fx.tick(session, at + 120_000)
    expect(running(session)).toEqual(['weekly-row', 'held-row'])
    expect(session.state.poolReadings?.['codex']).toMatchObject({ percent: 70, paceGap: null, held: 'five-hour' })
    expect(governsFacts(session.state, instant(at + 120_000))).not.toContain('weekly window')
    const changes = (await session.log.events()).filter((event) => event.kind === 'codex.account_read' && event.previousPlanType !== undefined)
    expect(changes).toMatchObject([{ previousPlanType: 'prolite', account: { planType: 'another-plan' } }])

    await fx.change((world) => {
      world.account = { rateLimits: {
        planType: 'another-plan',
        primary: { usedPercent: 96, windowDurationMins: 300, resetsAt: Math.floor(at / 1000) + 3_600 },
      } }
    })
    await fx.add('short-window-held')
    await fx.tick(session, at + 180_000)
    expect(running(session)).toEqual(['weekly-row', 'held-row'])
    expect(governsFacts(session.state, instant(at + 180_000))).toContain('(five-hour)')
  } finally {
    await session?.close()
    await fx.close()
  }
})

const share = (usedPercent: number) => ({ rateLimits: { planType: 'pro', primary: { usedPercent, windowDurationMins: 300, resetsAt: Math.floor(prolite.readAt / 1000) + 3_600 } } })

it.each([
  { reader: 20, account: 97, started: ['reader-row'] },
  { reader: 97, account: 20, started: [] },
])('lets a named reader at $reader% govern its Codex pool while the default account reads $account%', async ({ reader, account, started }) => {
  const at = prolite.readAt
  const print = JSON.stringify({ fiveHourPct: reader, weekPct: null, resetsAt: null })
  const fx = await limitDaemon(`codex-reader-${reader}`, {
    at: new Date(at).toISOString(),
    pools: { codex: { concurrency: 4, budget: { shape: 'window', ceilingPct: 95, pace: 'none', reader: { command: ['echo', print] } } } },
  })
  let session: DaemonSession | undefined
  try {
    session = await fx.open()
    await fx.change((world) => { world.account = share(account) })
    await fx.add('reader-row')
    await fx.tick(session, at)
    expect(running(session)).toEqual(started)
    expect(session.state.poolReadings?.['codex']).toMatchObject({ percent: reader, held: 'five-hour' })
  } finally {
    await session?.close()
    await fx.close()
  }
})

it('warns once for each banked reset across the runs of an instance', async () => {
  const at = prolite.readAt
  const hour = 3_600_000
  const fx = await limitDaemon('reset-first-run', {
    at: new Date(at).toISOString(),
    pools: { codex: { concurrency: 4, budget: { shape: 'window', ceilingPct: 95 } } },
  })
  const expiring = (...hours: readonly number[]) => fx.change((world) => {
    const credit = prolite.result.rateLimitResetCredits.credits[0]!
    world.account = {
      ...prolite.result,
      rateLimitResetCredits: {
        availableCount: hours.length,
        credits: hours.map((after) => ({ ...credit, expiresAt: Math.floor((at + after * hour) / 1000) })),
      },
    }
    world.panes['pane-nova'] = { ...BUSY, working: false }
  })
  const warnings = async () => (await fx.world()).prompts.filter(({ text }) => text.includes('banked Codex usage reset')).length
  const oneRun = async (run: string, when: number) => {
    fx.setClock(when)
    const session = await fx.open(run)
    try {
      await fx.tick(session, when)
      await session.reportBlocked()
    } finally { await session.close() }
  }
  try {
    await expiring(20)
    await oneRun('reset-first-run', at)
    expect(await warnings()).toBe(1)
    await oneRun('reset-second-run', at + 12 * hour)
    expect(await warnings()).toBe(1)
    await expiring(50)
    await oneRun('reset-third-run', at + 21 * hour)
    expect(await warnings()).toBe(2)
  } finally { await fx.close() }
})

it('refuses a Codex effort the model does not list, naming the levels it takes, and starts the row once it is mended', async () => {
  const at = prolite.readAt
  const fx = await limitDaemon('codex-efforts', { at: new Date(at).toISOString() })
  let session: DaemonSession | undefined
  try {
    session = await fx.open()
    await fx.add('listed', { agent: { kind: 'codex', model: 'gpt-6.3-astra', effort: 'persistent' } })
    await fx.add('typo', { agent: { kind: 'codex', model: 'gpt-6.3-astra', effort: 'hihg' } })
    await fx.add('unlisted', { agent: { kind: 'codex', model: 'gpt-5.5 ', effort: 'max' } })
    await fx.tick(session, at)
    await fx.tick(session, at + 60_000)

    expect((await fx.world()).starts.map(({ name }) => name)).toEqual(['listed'])
    expect(running(session)).toEqual(['listed'])
    expect(session.state.heldRows).toMatchObject([
      { task: 'typo', why: 'effort-codex: gpt-6.3-astra does not take reasoning effort hihg; it takes low, medium, high, xhigh, max, ultra, persistent' },
      { task: 'unlisted', why: 'effort-codex: gpt-5.5 does not take reasoning effort max; it takes low, medium, high, xhigh' },
    ])
    // Said once, not on every tick.
    expect((await session.log.events()).filter((event) => event.kind === 'task.held')).toHaveLength(2)

    // A Codex release that adds the level lifts the hold when the list is read again.
    await fx.change((world) => { world.models = { ...world.models, 'gpt-5.5': ['low', 'medium', 'high', 'xhigh', 'max'] } })
    await fx.tick(session, at + 11 * 60_000)
    expect(running(session)).toEqual(['listed', 'unlisted'])
    const args = (await fx.world()).starts.find(({ name }) => name === 'unlisted')?.args ?? []
    expect(args).toContain('-m')
    expect(args[args.indexOf('-m') + 1]).toBe('gpt-5.5')
    const effort = 'model_reasoning_effort="max"'
    expect(args).toContain(effort)
    expect(args[args.indexOf(effort) - 1]).toBe('-c')
  } finally {
    await session?.close()
    await fx.close()
  }
})

it.each(['named populated', 'named empty', 'default populated', 'default empty'])('refuses an unlisted effort on a later Codex link (%s)', async (scenario) => {
  const at = prolite.readAt
  const fx = await limitDaemon('codex-effort-fall', {
    at: new Date(at).toISOString(),
    pools: { full: { concurrency: 1 }, spare: { concurrency: 4 } },
  })
  const named = scenario.startsWith('named')
  const effort = named ? 'max' : 'persistent'
  const agent = [
    { kind: 'codex', model: 'gpt-6.3-astra', effort: 'high', pool: 'full', waitMinutes: 0 },
    { kind: 'codex', ...(named ? { model: 'gpt-5.5 ' } : {}), effort, pool: 'spare' },
  ]
  let session: DaemonSession | undefined
  try {
    await fx.change((world) => {
      if (scenario.endsWith('empty')) world.models = { ...world.models, 'gpt-5.5': [] }
      world.defaultModel = 'gpt-5.5'
    })
    session = await fx.open()
    await fx.add('first', { agent })
    await fx.add('falls', { agent })
    await fx.tick(session, at)
    await fx.tick(session, at + 60_000)
    expect((await fx.world()).starts.map(({ name }) => name)).toEqual(['first'])
    expect(running(session)).toEqual(['first'])
    expect((await session.log.events()).filter((event) => event.kind === 'queue.rowRefused')).toMatchObject([
      { row: 'falls', why: expect.stringContaining(`gpt-5.5 does not take reasoning effort ${effort}`) as string },
    ])
  } finally {
    await session?.close()
    await fx.close()
  }
})

it.each([undefined, 97])('uses a rolled-over session window only with a measured figure (%s)', async (usedPercent) => {
  const at = prolite.readAt
  const fx = await limitDaemon('codex-session-rollover', {
    at: new Date(at).toISOString(),
    pools: { codex: { concurrency: 4, budget: { shape: 'window', ceilingPct: 95 } } },
  })
  let session: DaemonSession | undefined
  try {
    const sessions = join(fx.codexHome, 'sessions')
    await mkdir(sessions)
    await writeFile(join(sessions, 'rollout-test.jsonl'), JSON.stringify({
      timestamp: new Date(at - 2_000).toISOString(),
      payload: {
        type: 'token_count',
        rate_limits: {
          primary: { used_percent: usedPercent, window_minutes: 300, resets_at: Math.floor(at / 1000) - 1 },
        },
      },
    }) + '\n')
    session = await fx.open()
    await fx.add('session-row')
    await fx.tick(session, at)
    if (usedPercent === undefined) {
      expect(running(session)).toEqual([])
      expect(session.state.poolReadings?.['codex']).toBeUndefined()
      expect(await session.log.events()).toContainEqual(expect.objectContaining({
        kind: 'queue.rowRefused', row: 'session-row', why: 'pool-reading-unavailable',
      }))
    } else {
      expect(running(session)).toEqual(['session-row'])
      expect(session.state.poolReadings?.['codex']).toMatchObject({ percent: 0 })
    }
  } finally {
    await session?.close()
    await fx.close()
  }
})

it.each(['named empty', 'default empty', 'default populated'])('checks the model effort before taking a seat (%s)', async (scenario) => {
  const at = prolite.readAt
  const fx = await limitDaemon('codex-no-effort-levels', { at: new Date(at).toISOString() })
  let session: DaemonSession | undefined
  try {
    const named = scenario === 'named empty'
    const levels = scenario === 'default populated' ? ['low', 'medium', 'high', 'xhigh'] : []
    const effort = named ? 'max' : 'persistent'
    const agent = { kind: 'codex', ...(named ? { model: 'gpt-5.5' } : {}) }
    await fx.change((world) => {
      world.models = { ...world.models, 'gpt-5.5': levels }
      world.defaultModel = 'gpt-5.5'
    })
    session = await fx.open()
    await fx.add('explicit', { agent: { ...agent, effort } })
    await fx.add('implicit', { agent })
    await fx.tick(session, at)
    await fx.tick(session, at + 60_000)
    expect(running(session)).toEqual(['implicit'])
    expect(session.state.heldRows).toMatchObject([
      { task: 'explicit', why: `effort-codex: gpt-5.5 does not take reasoning effort ${effort}; ${levels.length === 0 ? 'it lists no reasoning efforts' : 'it takes low, medium, high, xhigh'}` },
    ])
  } finally {
    await session?.close()
    await fx.close()
  }
})
