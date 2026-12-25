import { expect, it } from 'vitest'

import { instanceStatus, statusLog, statusSeed } from '../../../packages/deciding/src/index.js'

import type { DaemonSession } from '../src/main.js'
import { account, BUSY, CLAUDE_IDLE, codexLimit, limitDaemon } from './fixtures/limit-daemon.js'

type Fixture = Awaited<ReturnType<typeof limitDaemon>>

const CODEX_POOL = { codex: { concurrency: 4, budget: { shape: 'window', ceilingPct: 95, pace: 'none' } } }
const running = (session: DaemonSession) => session.state.running.map((row) => String(row.task.id)).sort()

async function replay(name: string, options: Parameters<typeof limitDaemon>[1], body: (fx: Fixture, session: DaemonSession) => Promise<void>) {
  const fx = await limitDaemon(name, options)
  let session: DaemonSession | undefined
  try {
    session = await fx.open()
    await body(fx, session)
  } finally {
    await session?.close()
    await fx.close()
  }
}

/** What neither outage may ever leave in the log again. */
async function neverBlamed(fx: Fixture, session: DaemonSession) {
  const events = await fx.events(session)
  expect(events.filter((event) => event.kind === 'runner.probed' && event.faults.length > 0)).toEqual([])
  expect(events.filter((event) => event.kind === 'fault.raised')).toEqual([])
  expect(events.filter((event) => event.kind === 'task.abandoned' || event.kind === 'task.nudged' || event.kind === 'task.status_asked')).toEqual([])
}

const OUTAGES = [
  { night: '11-dec', start: '2026-12-11T18:05:00-05:00', limit: '2026-12-11T18:10:53-05:00', during: '2026-12-11T19:30:00-05:00',
    printed: '8:39 PM', resetsAt: '2026-12-11T20:39:25-05:00', before: '2026-12-11T20:39:30-05:00', after: '2026-12-11T20:40:01-05:00' },
  { night: '12-dec', start: '2026-12-12T06:20:00-05:00', limit: '2026-12-12T06:26:25-05:00', during: '2026-12-12T07:45:00-05:00',
    printed: '9:01 AM', resetsAt: '2026-12-12T09:01:25-05:00', before: '2026-12-12T09:01:30-05:00', after: '2026-12-12T09:02:01-05:00' },
] as const

for (const outage of OUTAGES) {
  const stopped = codexLimit('https://chatgpt.com/settings/usage to purchase more credits or try again at', `${outage.printed}.`)
  const spent = account({ used: 100, resetsAt: outage.resetsAt })
  const fresh = account({ used: 0, resetsAt: '2026-12-12T23:00:00-05:00' })

  it(`replays ${outage.night} with every pane dead: nothing starts before the reset, and every row starts after it`, async () => {
    await replay(`${outage.night}-dead`, { at: outage.start, pools: CODEX_POOL }, async (fx, session) => {
      await fx.change((world) => { world.account = account({ used: 90, resetsAt: outage.resetsAt }) })
      await fx.add('one')
      await fx.tick(session, outage.start)
      expect(running(session)).toEqual(['one'])

      await fx.change((world) => {
        world.account = spent
        world.panes['pane-one'] = stopped
      })
      await fx.tick(session, outage.limit)
      expect((await fx.events(session)).filter((event) => event.kind === 'task.limited')).toHaveLength(1)
      await fx.change((world) => { world.panes = {} })
      await fx.add('new-row')
      await fx.tick(session, outage.during)
      expect(running(session)).toEqual([])
      await fx.tick(session, outage.before)
      expect(running(session)).toEqual([])
      expect(Object.keys((await fx.world()).panes)).toEqual([])

      // No pane runs, so nothing but the clock and the daemon's own meter read can open the pool.
      await fx.change((world) => { world.account = fresh })
      await fx.tick(session, outage.after)
      await fx.tick(session, Date.parse(outage.after) + 1_000)
      expect(running(session)).toEqual(['new-row', 'one'])
      const prompts = (await fx.world()).prompts
      expect(prompts.filter((prompt) => prompt.to === 'one').at(-1)?.text).toContain('a usage limit ended that pane')
      expect(prompts.find((prompt) => prompt.to === 'new-row')?.text).not.toContain('usage limit')
      await neverBlamed(fx, session)
    })
  })

  it(`replays ${outage.night} with the panes alive: each is held, then told to continue at the reset`, async () => {
    await replay(`${outage.night}-alive`, { at: outage.start, pools: CODEX_POOL }, async (fx, session) => {
      await fx.change((world) => { world.account = account({ used: 90, resetsAt: outage.resetsAt }) })
      await fx.add('one')
      await fx.tick(session, outage.start)
      await fx.change((world) => { world.account = spent; world.panes['pane-one'] = stopped })
      await fx.tick(session, outage.limit)
      await fx.tick(session, outage.during)
      await fx.tick(session, outage.before)
      expect(running(session)).toEqual(['one'])
      expect((await fx.world()).prompts).toHaveLength(1)

      await fx.change((world) => { world.account = fresh })
      await fx.tick(session, outage.after)
      expect((await fx.world()).prompts.map((prompt) => prompt.to)).toEqual(['one', 'one'])

      // The old line is still painted: first before the pane repaints, then above the running turn.
      const at = Date.parse(outage.after)
      await fx.tick(session, at + 5_000)
      await fx.change((world) => { world.panes['pane-one'] = { ...BUSY, screen: `${stopped.screen}\n\n› Continue your work\n\n${BUSY.screen}` } })
      await fx.tick(session, at + 180_000)
      expect((await fx.events(session)).filter((event) => event.kind === 'task.limited')).toHaveLength(1)
      expect((await fx.world()).prompts).toHaveLength(2)
      await neverBlamed(fx, session)
    })
  })
}

it('reads the dated reset Codex prints for another day', async () => {
  await replay('dated', { at: '2026-12-11T23:00:00-05:00' }, async (fx, session) => {
    await fx.add('one')
    await fx.tick(session, '2026-12-11T23:00:00-05:00')
    await fx.change((world) => {
      world.panes['pane-one'] = codexLimit('https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 12th, 2026', '4:00 AM.')
    })
    await fx.tick(session, '2026-12-12T00:08:00-05:00')
    expect(session.state.limited).toMatchObject([{ until: Date.parse('2026-12-12T04:01:00-05:00'), owed: true }])
  })
})

it('holds a quiet pane on a limited pool whose own limit line is out of sight, and continues it', async () => {
  await replay('scrolled', { at: '2026-12-12T06:20:00-05:00' }, async (fx, session) => {
    await fx.add('seen')
    await fx.add('scrolled')
    await fx.tick(session, '2026-12-12T06:20:00-05:00')
    await fx.change((world) => {
      world.panes['pane-seen'] = codexLimit('or try again at 9:01 AM.')
      world.panes['pane-scrolled'] = { screen: '  docs/report.md\n  New activity · enter/esc latest', working: false, agent: true }
    })
    for (const at of ['06:26:00', '06:29:00', '06:50:00', '07:20:00', '08:50:00']) await fx.tick(session, `2026-12-12T${at}-05:00`)
    expect(running(session)).toEqual(['scrolled', 'seen'])
    await neverBlamed(fx, session)
    await fx.tick(session, '2026-12-12T09:02:01-05:00')
    expect((await fx.world()).prompts.slice(2).map((prompt) => prompt.to).sort()).toEqual(['scrolled', 'seen'])
  })
})

it.each([
  { label: 'guessed', message: 'Visit https://chatgpt.com/settings/usage to purchase more credits.', resetAt: null,
    held: 'usage-limit-retry', until: '2030-01-15T00:11:00Z' },
  { label: 'observed', message: 'or try again at 7:24 PM.', resetAt: Date.parse('2030-01-15T00:24:00Z'),
    held: 'usage-limit', until: '2030-01-15T00:25:00Z' },
])('preserves a $label reset when a quiet pane inherits a hold', async ({ label, message, resetAt, held, until }) => {
  const start = '2030-01-15T00:00:00Z'
  const during = '2030-01-15T00:09:00Z'
  await replay(`quiet-${label}`, { at: start }, async (fx, session) => {
    await fx.add('seen')
    await fx.add('quiet')
    await fx.tick(session, start)
    await fx.change((world) => {
      world.panes['pane-seen'] = codexLimit(message)
      world.panes['pane-quiet'] = { screen: '  docs/report.md\n  New activity · enter/esc latest', working: false, agent: true }
    })
    await fx.tick(session, '2030-01-15T00:06:00Z')
    await fx.tick(session, during)
    const events = await fx.events(session)
    expect(events.filter(event => event.kind === 'task.limited')).toMatchObject([
      { task: 'seen', until: Date.parse(until) },
      { task: 'quiet', until: Date.parse(until) },
    ])
    const seed = statusSeed({ seeds: { rate: 1, ceiling: 80 }, pools: session.state.pools }, 'America/New_York')
    const now = Date.parse(during)
    const log = statusLog(events.map(event => JSON.stringify(event)), seed, now)
    const model = instanceStatus({ seed, lanes: [], integrations: [], harnesses: [] }, [log], [], [], now)
    expect(model.pools.find(pool => pool.id === 'codex')).toMatchObject({ held, resetAt })
  })
})

it('restarts a row whose agent exited at the limit and left its shell open', async () => {
  await replay('shell', { at: '2026-12-12T06:20:00-05:00' }, async (fx, session) => {
    await fx.add('one')
    await fx.tick(session, '2026-12-12T06:20:00-05:00')
    await fx.change((world) => { world.panes['pane-one'] = { ...codexLimit('or try again at 9:01 AM.'), agent: false } })
    await fx.tick(session, '2026-12-12T06:26:00-05:00')
    await fx.tick(session, '2026-12-12T09:02:01-05:00')
    await fx.tick(session, '2026-12-12T09:02:02-05:00')
    expect(running(session)).toEqual(['one'])
    expect((await fx.world()).panes['pane-one']).toEqual(BUSY)
    await neverBlamed(fx, session)
  })
})

it('asks the meter when the line names no reset, and waits longer each time nothing answers', async () => {
  await replay('unknown', { at: '2026-12-12T06:20:00-05:00' }, async (fx, session) => {
    const at = Date.parse('2026-12-12T06:26:00-05:00')
    await fx.add('one')
    await fx.tick(session, '2026-12-12T06:20:00-05:00')
    await fx.change((world) => { world.panes['pane-one'] = codexLimit('https://chatgpt.com/settings/usage to purchase more credits.') })
    const until = () => Number(session.state.limited?.at(-1)?.until)
    await fx.tick(session, at)
    expect(until() - at).toBe(5 * 60_000)
    expect(session.state.limited?.at(-1)?.guessed).toBe(true)

    // The wait ends, and Codex now answers with the exact second.
    await fx.change((world) => { world.account = account({ used: 100, resetsAt: '2026-12-12T09:01:25-05:00' }) })
    await fx.tick(session, at + 5 * 60_000)
    expect(until()).toBe(Date.parse('2026-12-12T09:02:25-05:00'))
    expect((await fx.world()).prompts).toHaveLength(1)
  })
})

it('refreshes a stale Codex meter itself when no pane is running', async () => {
  await replay('idle-meter', { at: '2026-12-12T06:20:00-05:00', pools: CODEX_POOL }, async (fx, session) => {
    // No session file exists and Codex does not answer: the pool is unread, and the row waits.
    await fx.add('one')
    await fx.tick(session, '2026-12-12T06:20:00-05:00')
    await fx.tick(session, '2026-12-12T06:20:59-05:00')
    expect(running(session)).toEqual([])
    expect((await fx.world()).accountReads).toBe(1)

    await fx.change((world) => { world.account = account({ used: 12, resetsAt: '2026-12-12T11:00:00-05:00' }) })
    await fx.tick(session, '2026-12-12T06:21:01-05:00')
    await fx.tick(session, '2026-12-12T06:21:02-05:00')
    expect(running(session)).toEqual(['one'])
  })
})

it('asks Codex itself when a Codex pool\'s reader command can only give a stale figure', async () => {
  const print = JSON.stringify({ fiveHourPct: 100, weekPct: null, resetsAt: null, stale: 'STALE: 2 h old' })
  const pools = { codex: { concurrency: 4, budget: { shape: 'window', ceilingPct: 95, pace: 'none', reader: { command: ['echo', print] } } } }
  await replay('stale-reader', { at: '2026-12-12T09:05:00-05:00', pools }, async (fx, session) => {
    await fx.change((world) => { world.account = account({ used: 0, resetsAt: '2026-12-12T14:00:00-05:00' }) })
    await fx.add('one')
    await fx.tick(session, '2026-12-12T09:05:00-05:00')
    await fx.tick(session, '2026-12-12T09:05:01-05:00')
    expect(running(session)).toEqual(['one'])
  })
})

it('holds a Claude pane on the line its turn ends with, in the zone the line names', async () => {
  await replay('claude', { at: '2026-12-12T01:00:00-05:00', kind: 'claude' }, async (fx, session) => {
    await fx.add('one')
    await fx.tick(session, '2026-12-12T01:00:00-05:00')
    expect(running(session)).toEqual(['one'])
    await fx.change((world) => {
      world.panes['pane-one'] = { working: false, agent: true, screen: [
        '● You\'ve hit your 5-hour limit · resets 3am (America/New_York) · out of usage credits', '', '╭─────╮', '│ >   │', '╰─────╯',
      ].join('\n') }
    })
    for (const at of ['01:10:00', '01:40:00', '02:20:00', '03:00:30']) await fx.tick(session, `2026-12-12T${at}-05:00`)
    expect(session.state.limited).toMatchObject([{ until: Date.parse('2026-12-12T03:01:00-05:00'), pool: 'claude' }])
    await neverBlamed(fx, session)
    await fx.tick(session, '2026-12-12T03:01:01-05:00')
    expect((await fx.world()).prompts).toHaveLength(2)
  })
})

/**
 * A row stopped by a Codex limit at 6:10 PM, with its pane dead, that falls to
 * the Claude link of its chain. The Codex reset is 8:39 PM. `first` is what the
 * Claude pane shows when it starts: a working one hides a hold read for the wrong
 * pool, because a working pane ends its hold at once.
 */
async function fallenToClaude(name: string, first: typeof BUSY, body: (fx: Fixture, session: DaemonSession) => Promise<void>) {
  const byClass = { either: [{ kind: 'codex', pool: 'codex', waitMinutes: 10 }, { kind: 'claude', pool: 'claude' }] }
  await replay(name, { at: '2026-12-11T18:05:00-05:00', byClass, pools: { codex: { concurrency: 4 }, claude: { concurrency: 4 } } }, async (fx, session) => {
    await fx.add('one', { class: 'either' })
    await fx.tick(session, '2026-12-11T18:05:00-05:00')
    await fx.change((world) => { world.panes['pane-one'] = codexLimit('or try again at 8:39 PM.') })
    await fx.tick(session, '2026-12-11T18:10:00-05:00')
    await fx.change((world) => { world.panes = {}; world.fresh = first })
    await fx.tick(session, '2026-12-11T18:10:05-05:00')
    expect(session.state.running.map((row) => [String(row.task.id), row.pool])).toEqual([['one', 'claude']])
    await body(fx, session)
  })
}
const ofKind = async (fx: Fixture, session: DaemonSession, ...kinds: string[]) =>
  (await fx.events(session)).filter((event) => kinds.includes(event.kind))

it('keeps the limited pool shut until its reset while a row of its works on another pool', async () => {
  await fallenToClaude('fallen-open', BUSY, async (fx, session) => {
    await fx.add('codex-only')
    for (const at of ['18:10:10', '18:10:15', '19:30:00', '20:39:30']) {
      await fx.tick(session, `2026-12-11T${at}-05:00`)
      expect(running(session)).toEqual(['one'])
    }
    await fx.tick(session, '2026-12-11T20:40:01-05:00')
    expect(running(session)).toEqual(['codex-only', 'one'])
  })
})

it('abandons a fallback pane that dies, and does not take the old limit for the cause', async () => {
  await fallenToClaude('fallen-dead', CLAUDE_IDLE, async (fx, session) => {
    await fx.change((world) => { world.panes = {} })
    for (const at of ['18:10:10', '18:12:05', '18:30:00', '20:40:01']) await fx.tick(session, `2026-12-11T${at}-05:00`)
    expect(await ofKind(fx, session, 'task.abandoned')).toMatchObject([{ task: 'one', why: 'pane-closed' }])
    expect(await ofKind(fx, session, 'task.limit_requeued')).toHaveLength(1)
    expect(await ofKind(fx, session, 'task.started')).toHaveLength(2)
  })
})

it('nudges a fallback pane that goes quiet, long before the old limit resets', async () => {
  await fallenToClaude('fallen-quiet', CLAUDE_IDLE, async (fx, session) => {
    for (const at of ['18:10:10', '18:20:00', '18:29:00']) await fx.tick(session, `2026-12-11T${at}-05:00`)
    expect(await ofKind(fx, session, 'task.nudged')).toEqual([])
    for (const at of ['18:31:00', '18:32:00']) await fx.tick(session, `2026-12-11T${at}-05:00`)
    expect(await ofKind(fx, session, 'task.nudged')).toMatchObject([{ task: 'one' }])
  })
})

it('leaves a busy fallback pane alone: its work is still recorded while the old limit stands', async () => {
  await fallenToClaude('fallen-busy', BUSY, async (fx, session) => {
    const start = Date.parse('2026-12-11T18:11:00-05:00')
    for (let minute = 0; minute <= 90; minute += 5) await fx.tick(session, start + minute * 60_000)
    expect(running(session)).toEqual(['one'])
    expect(await ofKind(fx, session, 'task.nudged', 'task.abandoned', 'task.limit_lifted')).toEqual([])
  })
})

it('reads the reset off the line above a Claude limit menu that names none', async () => {
  await replay('claude-menu', { at: '2026-12-11T18:05:00-05:00', kind: 'claude' }, async (fx, session) => {
    await fx.add('one')
    await fx.tick(session, '2026-12-11T18:05:00-05:00')
    // Built by hand from the recorded menu and the recorded limit line: no pane was recorded showing both.
    await fx.change((world) => {
      world.panes['pane-one'] = { working: false, agent: true, screen: [
        '● You\'ve hit your 5-hour limit · resets 8:40pm (America/New_York)', '', '/rate-limit-options', 'What do you want to do?', '',
        '❯ 1. Stop and wait for limit to reset', '  2. Upgrade your plan',
      ].join('\n') }
    })
    await fx.add('new-row')
    for (const at of ['18:10:00', '18:16:00', '20:40:30']) await fx.tick(session, `2026-12-11T${at}-05:00`)
    expect(running(session)).toEqual(['one'])
    expect(session.state.limited).toMatchObject([{ until: Date.parse('2026-12-11T20:41:00-05:00') }])
  })
})

it('asks the meter before it abandons a pane that closed with no limit logged yet', async () => {
  await replay('closed-first', { at: '2026-12-11T18:05:00-05:00', pools: CODEX_POOL }, async (fx, session) => {
    await fx.change((world) => { world.account = account({ used: 90, resetsAt: '2026-12-11T20:39:25-05:00' }) })
    await fx.add('closed')
    await fx.add('shown')
    await fx.tick(session, '2026-12-11T18:05:00-05:00')
    expect(running(session)).toEqual(['closed', 'shown'])
    await fx.change((world) => {
      world.account = account({ used: 100, resetsAt: '2026-12-11T20:39:25-05:00' })
      delete world.panes['pane-closed']
      world.panes['pane-shown'] = codexLimit('or try again at 8:39 PM.')
    })
    for (const at of ['18:10:00', '18:16:00', '20:40:00']) await fx.tick(session, `2026-12-11T${at}-05:00`)
    expect(running(session)).toEqual(['shown'])

    await fx.change((world) => { world.account = account({ used: 0, resetsAt: '2026-12-12T01:40:00-05:00' }) })
    for (const at of ['20:40:26', '20:40:27']) await fx.tick(session, `2026-12-11T${at}-05:00`)
    expect(running(session)).toEqual(['closed', 'shown'])
    await neverBlamed(fx, session)
  })
})

it('still abandons a pane that closed while the meter shows room', async () => {
  await replay('closed-with-room', { at: '2026-12-11T18:05:00-05:00', pools: CODEX_POOL }, async (fx, session) => {
    await fx.change((world) => { world.account = account({ used: 40, resetsAt: '2026-12-11T20:39:25-05:00' }) })
    await fx.add('one')
    await fx.tick(session, '2026-12-11T18:05:00-05:00')
    await fx.change((world) => { world.panes = {} })
    await fx.tick(session, '2026-12-11T18:10:00-05:00')
    expect(await ofKind(fx, session, 'task.abandoned')).toMatchObject([{ task: 'one', why: 'pane-closed' }])
  })
})
