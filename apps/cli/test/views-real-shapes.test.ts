/**
 * The status, status line and recap views over made-up records shaped like the
 * records a long-running instance holds: crashed runs whose logs stay open,
 * logs that are mostly refusal and progress lines, and recap receipts with
 * hundreds of repeated entries.
 */
import { chmod, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { instant, taskId, type RecapData } from '@positronic/deciding'
import { defaultLocksRoot, machineLocks, type HeldLock } from '@positronic/locks'

import { runClaimResource } from '../../daemon/src/claim.js'
import { renderRecap } from '../../../renderers/recap/index.js'
import { formatStatusLine } from '../../../renderers/statusline/format.js'
import { questions, writeConfig } from '../src/install-config.js'
import { recapCommand } from '../src/recap-command.js'
import { status } from '../src/status.js'

/** The logs a status opened for their readings, by run. */
const picked = vi.hoisted((): string[] => [])
vi.mock('@positronic/runtime', async (original) => {
  const runtime = await original<typeof import('@positronic/runtime')>()
  return { ...runtime, pickLogLines: (path: string, kinds: readonly string[]) => {
    if (kinds.includes('pool.budget_read')) picked.push(path.split('/').at(-2)!)
    return runtime.pickLogLines(path, kinds)
  } }
})

const AT = Date.parse('2026-10-15T03:00:00Z')
const box = { folder: '' }
const stateHome = () => join(box.folder, 'state')
const instanceState = () => join(stateHome(), 'positronic', 'nova')
const env = () => ({ XDG_STATE_HOME: stateHome(), HOME: box.folder })
const held: HeldLock[] = []

beforeEach(async () => {
  picked.length = 0
  box.folder = await mkdtemp(join(tmpdir(), 'positronic-views-'))
  const answers = ['nova', box.folder, 'codex', '', '']
  await writeConfig(await questions(async () => answers.shift()!, box.folder))
  const tools = join(box.folder, 'bin')
  await mkdir(tools)
  await writeFile(join(tools, 'herdr'), '#!/bin/sh\nexit 1\n')
  await chmod(join(tools, 'herdr'), 0o755)
  vi.stubEnv('PATH', `${tools}:${process.env['PATH'] ?? ''}`)
})
afterEach(async () => {
  for (const lock of held.splice(0)) await lock.release()
  vi.unstubAllEnvs()
  await rm(box.folder, { recursive: true, force: true })
})

type Line = string | Readonly<Record<string, unknown>>

/** A run folder whose log has these lines. Its file time is `AT + modified`. */
async function runLog(id: string, lines: readonly Line[], modified = 0): Promise<void> {
  const folder = join(instanceState(), 'runs', id)
  await mkdir(folder, { recursive: true })
  const path = join(folder, 'log.jsonl')
  const text = lines.map((line, index) => typeof line === 'string' ? line
    : JSON.stringify({ id: `event-${index + 1}`, at: AT + modified + index, ...line }))
  await writeFile(path, text.join('\n') + '\n')
  await utimes(path, (AT + modified) / 1000, (AT + modified) / 1000)
}

const claimed = (id: string) => ({ kind: 'run.claimed', runId: id, lane: 'night', title: `Run ${id}` })
const ended = { kind: 'run.ended', outcome: 'completed' }
const noRoom = {
  kind: 'run.no_room', task: 'big-row', why: 'pool-budget-reached', headroom: { kind: 'unknown', why: 'no reading' },
  committed: 0, shortfall: 0,
}

const DAY = 86_400_000
const poolRead = (pool: string, percent: number) => ({ kind: 'pool.budget_read', pool, reading: { shape: 'window', percent } })

/** Name these pools in the instance's config. */
async function configure(...names: string[]): Promise<void> {
  const answers = ['nova', box.folder, 'codex', '', '']
  await writeConfig({ ...await questions(async () => answers.shift()!, box.folder),
    pools: Object.fromEntries(names.map(name => [name, { concurrency: 1, budget: { shape: 'window' as const, ceilingPct: 90 } }])) })
}

/** Hold the run's claim as a live daemon does. */
async function live(id: string): Promise<void> {
  const locks = machineLocks({ instance: 'nova', root: defaultLocksRoot(env(), box.folder) })
  const claim = await locks.acquire({ kind: 'resource', resource: runClaimResource('nova', id) })
  if (claim.kind !== 'held') throw new Error('claim not taken')
  held.push(claim.lock)
}

async function view(...args: string[]) {
  const result = await status([...args, '--folder', box.folder], undefined, env(), box.folder)
  expect(result.stderr).toBe('')
  return result.stdout
}
const model = async () => JSON.parse(await view('--json', '--version', '3'))

const pane = (source: string, percent: number, at: number) => ({ kind: 'window.read', at, readings: [
  { kind: 'reading', source, percent, weekPercent: 7, readAt: at, resetAt: at + 3_600_000, resetFace: '1:00am', paneState: 'working' }] })
/** A `herdr` that says the chat agent is in this pane. */
const chatIn = (id: string) => writeFile(join(box.folder, 'bin', 'herdr'),
  `#!/bin/sh\nprintf '%s\\n' '{"result":{"agent":{"pane_id":"${id}"}}}'\n`)

describe('status over an instance with crashed runs', () => {
  it('lists only the run a live daemon holds as running, and names the ones that never ended', async () => {
    await runLog('crashed', [claimed('crashed'), noRoom], -2000)
    await runLog('finished', [claimed('finished'), ended, { kind: 'phase.entered', phase: 'idle' }], -1000)
    await runLog('tonight', [claimed('tonight')])
    await live('tonight')

    expect(await model()).toMatchObject({
      runs: [{ id: 'tonight' }], displayRunId: 'tonight', unended: [{ id: 'crashed', updatedAt: AT - 1999 }],
    })
    const terminal = await view()
    expect(terminal.split('\n')[0]).toContain('Run tonight')
    expect(terminal.split('\n')[0]).toContain('0 open decisions from this run')
    // What is running comes first; the cleanup comes last, ready to paste.
    expect(terminal.trimEnd().split('\n').at(-1)).toBe(
      `1 run never ended and no daemon holds it: crashed; end it with: positronic run end crashed --folder ${box.folder}`)
    expect(terminal).not.toContain('finished')
  })

  it('says no run is live, in status and in the status line, when the only open log is a crashed one', async () => {
    await runLog('monday', [claimed('monday')], -5000)
    await runLog('tuesday', [claimed('tuesday')])

    expect(await view()).toContain('No run;')
    expect(await view()).toContain('2 runs never ended and no daemon holds them, newest tuesday; end them one at a time, starting with: positronic run end tuesday --folder ')
    const line = formatStatusLine(await model(), 120)
    expect(line).toContain('no run')
    expect(line).not.toContain('dispatching')
  })

  it('names no pool in the status line when none has a reading', async () => {
    await configure('agy')
    await runLog('tonight', [claimed('tonight')])
    await live('tonight')

    expect(formatStatusLine(await model(), 120)).toBe('Run tonight | idle | 0 handoffs | usage unknown')
  })

  it('does not parse the refusal and progress lines that fill a long log', async () => {
    // A status that parsed these cut lines would say part of the log cannot be read.
    const now = Date.now()
    await runLog('tonight', [claimed('tonight'),
      '{"kind":"run.no_room","task":', '{"kind":"progress.seen","task":', '{"kind":"runner.waited","task":',
      { kind: 'pool.budget_read', pool: 'codex', reading: { shape: 'window', percent: 92.12121212, paceGap: null } },
      noRoom], now - AT)
    await live('tonight')

    expect(await view()).toContain('pool codex — 92.1%')
    expect(await view()).not.toContain('cannot be read')
    expect((await model()).unrecorded).not.toContain('/runs/0/phase')
    // The run last wrote when its log did, although that last line is one status skips.
    expect((await model()).runs).toMatchObject([{ updatedAt: now + 5 }])
  })
  it('does not show a run that crashed a minute ago as running, nor its chat', async () => {
    const minuteAgo = Date.now() - 60_000
    await chatIn('w1:p1')
    await runLog('crashed', [claimed('crashed'), pane('w1:p1', 40, minuteAgo)], minuteAgo - AT)

    expect(await model()).toMatchObject({ runs: [], displayRunId: null, chat: null, unended: [{ id: 'crashed' }] })
    await live('crashed')
    expect(await model()).toMatchObject({ runs: [{ id: 'crashed' }], chat: { percent: 40 }, unended: [] })
  })

  it('keeps a live run ahead of the readings and holds a crash left behind', async () => {
    await configure('claude', 'codex')
    const now = Date.now()
    const limit = { kind: 'task.limited', task: 'row', pane: 'w1:p1', pool: 'codex', detail: 'limit',
      at: now - 60_000, resets: now + 60_000, until: now + 60_000 }
    await runLog('crashed', [claimed('crashed'), pane('w1:p1', 95, now - 120_000), limit], now - 60_000 - AT)
    await runLog('tonight', [claimed('tonight'), { ...poolRead('claude', 30), at: now - 90_000 }, { ...poolRead('codex', 20), at: now - 90_000 }], now - 90_000 - AT)
    await live('tonight')

    expect((await model()).pools).toMatchObject([
      { id: 'claude', percent: 30, freshness: 'fresh' }, { id: 'codex', percent: 20, held: null, freshness: 'fresh' }])
  })
})

describe('status over runs that overlap', () => {
  it.each([[['codex']], [[]]])('shows the reading taken last when a run that finished earlier took it (pools %j)', async names => {
    if (names.length) await configure(...names)
    // Two overlapping runs: `first` read the pool early and finished last.
    await runLog('first', [claimed('first'), { ...poolRead('codex', 20), at: AT - DAY - 5000 }, { ...ended, at: AT - DAY }], -DAY)
    await runLog('second', [claimed('second'), { ...poolRead('codex', 70), at: AT - DAY - 2000 }, { ...ended, at: AT - DAY - 1000 }], -DAY - 1000)
    await runLog('before', [claimed('before'), poolRead('codex', 5), ended], -2 * DAY)

    expect((await model()).pools).toMatchObject([{ id: 'codex', percent: 70, readAt: AT - DAY - 2000 }])
    if (names.length) expect(picked).toEqual(['first', 'second'])
  })

  it('shows the last reading of a pool the config does not name, and of one a live run read long ago', async () => {
    await configure('codex')
    await runLog('first', [claimed('first'), { ...poolRead('retired', 20), at: AT - DAY - 5000 }, { ...ended, at: AT - DAY }], -DAY)
    await runLog('second', [claimed('second'), { ...poolRead('retired', 70), at: AT - DAY - 2000 },
      { ...poolRead('codex', 60), at: AT - DAY - 1500 }, { ...ended, at: AT - DAY - 1000 }], -DAY - 1000)
    await runLog('tonight', [claimed('tonight'), { ...poolRead('codex', 10), at: AT - 2 * DAY }, noRoom])
    await live('tonight')

    expect((await model()).pools).toMatchObject([{ id: 'codex', percent: 60 }, { id: 'retired', percent: 70 }])
  })

  it.each([[2, 20], [60, 70]])('shows a live run\'s reading from %i minutes ago as %i%% when an ended run read 70%% since', async (ago, percent) => {
    await configure('codex')
    const now = Date.now()
    await runLog('finished', [claimed('finished'), { ...poolRead('codex', 70), at: now - 60_000 }, ended], now - 50_000 - AT)
    await runLog('tonight', [claimed('tonight'), { ...poolRead('codex', 20), at: now - ago * 60_000 }], now - AT)
    await live('tonight')

    expect((await model()).pools).toMatchObject([{ id: 'codex', percent, freshness: 'fresh' }])
  })

  it('shows a live run\'s working pane, not the figure an ended run\'s idle pane repeats', async () => {
    await configure('claude')
    const now = Date.now()
    const idle = pane('w1:p2', 30, now - 120_000)
    await runLog('finished', [claimed('finished'), { ...idle, readings: idle.readings.map(item => ({ ...item, paneState: 'idle' })) },
      { ...ended, at: now - 110_000 }], now - 110_000 - AT)
    await runLog('tonight', [claimed('tonight'), pane('w1:p1', 60, now - 180_000)], now - AT)
    await live('tonight')

    expect((await model()).pools).toMatchObject([{ id: 'claude', percent: 60, freshness: 'fresh' }])
    expect(await view()).toContain('pool claude — 60%')
  })
})

describe('status over old and damaged logs', () => {
  it('stops opening old logs once the newer ones answer for every configured pool', async () => {
    await configure('codex')
    for (const day of [1, 2, 3, 4]) await runLog(`day-${day}`, [claimed(`day-${day}`), poolRead('codex', day), ended], -day * DAY)

    expect(await view()).toContain('pool codex — no reading since')
    expect(picked).toEqual(['day-1'])
  })

  it.each([[[]], [['agy', 'codex']]])('finds the last reading of each pool in whichever ended run took it (pools %j)', async names => {
    if (names.length) await configure(...names)
    await runLog('day-1', [claimed('day-1'), poolRead('codex', 20), ended], -DAY)
    await runLog('day-2', [claimed('day-2'), poolRead('agy', 30), poolRead('codex', 90), ended], -2 * DAY)
    for (const day of [3, 4, 5]) await runLog(`day-${day}`, [claimed(`day-${day}`), poolRead('agy', 80), ended], -day * DAY)

    const terminal = await view()
    expect(terminal).toContain('pool agy — no reading since')
    expect(terminal).toContain('pool codex — no reading since')
  })

  it('looks past the newest old log for configured pools only', async () => {
    await configure('agy', 'codex')
    await runLog('day-1', [claimed('day-1'), poolRead('codex', 20), ended], -DAY)
    await runLog('day-2', [claimed('day-2'), poolRead('retired', 30), ended], -2 * DAY)

    expect((await model()).pools.map(({ id }: { id: string }) => id)).toEqual(['agy', 'codex'])
  })

  it('reads past a malformed line in an old log', async () => {
    await configure('codex')
    await runLog('day-1', [claimed('day-1'), '{"kind":"signal.seen","ta', poolRead('codex', 20),
      '{"kind":"pool.budget_read","pool":"cod', '{"kind":"pool.budget_read","pool":"codex"}', 'null', { kind: 'later.kind' }, ended], -DAY)
    await runLog('tonight', [claimed('tonight')])
    await live('tonight')

    expect((await model()).runs).toMatchObject([{ id: 'tonight' }])
    expect(await view()).toContain('pool codex — no reading since')
  })

  it.each([
    ['a line of its log', [claimed('tonight'), '{"kind":"signal.seen","ta', poolRead('codex', 20)], 'Run tonight'],
    ['its claim', ['{"kind":"run.claimed","ru', poolRead('codex', 20)], 'unknown'],
    ['a reading, whose percent is a word', [claimed('tonight'), poolRead('codex', 20),
      { kind: 'pool.budget_read', pool: 'codex', reading: { shape: 'window', percent: 'oops' } }], 'Run tonight'],
  ])('shows a live run that lost %s, and says what may be wrong', async (_case, lines, title) => {
    await runLog('tonight', lines)
    await live('tonight')

    const snapshot = await model()
    expect(snapshot).toMatchObject({ runs: [{ id: 'tonight' }], pools: [{ id: 'codex', percent: 20 }] })
    expect(snapshot.unrecorded).toEqual(expect.arrayContaining(['/runs/0/phase', '/runs/0/rows', '/runs/0/openDecisions']))
    expect(formatStatusLine(snapshot, 120)).toContain(`${title} | unknown |`)
    const terminal = await view()
    expect(terminal).toContain(`${title} — `)
    expect(terminal).toContain('part of the log of run tonight cannot be read; its phase and counts may be wrong')
  })

  it.each([
    ['one status reads', poolRead('codex', 20)],
    ['one status skips', { kind: 'progress.seen', task: 'row' }],
    ['one status skips, torn', '{"kind":"progress.seen","ta'],
    ['one status skips, before a blank line', JSON.stringify({ kind: 'runner.waited', task: 'row', at: AT }) + '\n'],
  ])('keeps the warning for a broken line whatever event follows it: %s', async (_case, next) => {
    await runLog('tonight', [claimed('tonight'), '{"kind":"signal.seen","ta', next])
    await live('tonight')

    expect((await model()).unrecorded).toContain('/runs/0/phase')
    expect(await view()).toContain('part of the log of run tonight cannot be read')
  })

  it('knows a run ended however much its daemon wrote afterwards', async () => {
    const after = Array.from({ length: 1000 }, () => noRoom)
    await runLog('finished', [claimed('finished'), ended, ...after], -1000)
    await runLog('again', [claimed('again'), ended, claimed('again'), ...after])
    expect((await model()).unended).toMatchObject([{ id: 'again' }])
  })
})

const report = (task: string, outcome: string, next: string | null = null) => ({
  task: taskId(task), completion: { kind: 'finished' as const, at: instant(AT), outcome, next },
  spend: { kind: 'unmeasured' as const, why: 'no spend measured for this task' },
})

const long = 'Built the page and pushed it. ' + 'Checked every state in a browser with taps and keys. '.repeat(12) + 'TAIL'

const night: RecapData = {
  counts: { finished: 13, queued: 1, needsHim: 11 },
  ran: [
    ...Array.from({ length: 12 }, (_, index) => report(`row-${index}`, long)),
    report('stuck-row', 'Blocked. The memory meter refused the run. Nothing was pushed.',
      'Free some memory, then resume the branch. After that run the suite.'),
    { task: taskId('quiet-row'), completion: { kind: 'abandoned', at: instant(AT), why: 'no-signal-past-backstop', lastSignal: { kind: 'went-working', at: instant(AT) } }, spend: { kind: 'unmeasured', why: 'no spend measured for this task' } },
  ],
  broke: Array.from({ length: 3 }, (_, index) => ({ what: 'harness-unreachable', at: instant(AT + index), fault: { kind: 'harness-unreachable' as const, detail: 'pane is unreadable' } })),
  waiting: Array.from({ length: 11 }, (_, index) => ({ id: 300 + index })),
  seeds: [], carried: [], ambiguities: [],
  refusedRows: [{ row: 'first-row', why: 'pool-reading-unavailable' }, { row: 'second-row', why: 'pool-reading-unavailable' }],
  settled: { dirty: Array.from({ length: 45 }, (_, index) => `?? notes/file-${index}.md`), push: { kind: 'up-to-date' }, at: instant(AT + 339) },
  undelivered: Array.from({ length: 200 }, (_, index) => ({
    prompt: 'quiet-task', to: 'quiet-row', at: instant(AT + index),
    why: 'Command failed: herdr agent prompt quiet-row You are the agent. Carry on.\n{"error":{"code":"agent_blocked","message":"agent quiet-row is blocked and requires interactive input"},"id":"cli"}\n',
  })),
  stillGoing: [], stopped: null,
  facts: {
    expected: [], unstarted: [taskId('late-row')], complete: false, dropped: [],
    present: [{ task: taskId('stuck-row'), outcome: 'Blocked. The memory meter refused the run.', next: null, blocked: true }],
  },
}

describe('a recap of a long night', () => {
  const { markdown, html } = renderRecap(night)

  it('counts blocked and abandoned work apart from finished work, and dates the run', () => {
    expect(markdown.split('\n')[0]).toBe('# 12 finished · 2 blocked or failed · 1 queued · 11 awaiting your decision')
    expect(markdown).toContain('Run closed 2026-10-15 03:00:00 UTC')
  })

  it('puts what waits for a person under their attention, and says where to act', () => {
    const attention = markdown.slice(markdown.indexOf('## Needs your attention'), markdown.indexOf('## Finished'))
    expect(attention).toContain('- 2 tasks blocked or failed: stuck-row, quiet-row. See What went wrong.')
    expect(attention).toContain('310. The record holds only the numbers; the questions are on your decisions page.')
    expect(markdown).toContain('- No commits to push.')
  })

  it('folds repeated entries into one row each', () => {
    expect(markdown).toContain('- Decisions 300, 301, 302, 303, 304, 305, 306, 307, 308, 309, 310')
    expect(markdown).toContain('- 45 uncommitted changes')
    expect(markdown.match(/Could not deliver quiet-task/g)).toHaveLength(1)
    expect(markdown).toContain('(200 times) — agent quiet-row is blocked and requires interactive input')
    expect(markdown).toContain('- Refused first-row, second-row — pool reading unavailable')
    expect(markdown).toContain('- 14 tasks — Unmeasured. no spend measured for this task')
  })

  it('counts a fault seen again instead of listing it again', () => {
    expect(markdown).toContain('- harness-unreachable — detail: pane is unreadable (3 times)')
    expect(markdown.match(/harness-unreachable/g)).toHaveLength(1)
  })

  it('does not stop at the number that opens a list', () => {
    const next = '1. Resume the branch. 2. Run the suite.'
    const { markdown } = renderRecap({ ...night, ran: [report('stuck-row', 'Blocked.', next)] })
    expect(markdown).toContain('Next: 1. Resume the branch.')
  })

  it('gives reasons in words', () => {
    expect(markdown).toContain('quiet-row — went quiet past its backstop')
    expect(markdown).not.toContain('no-signal-past-backstop')
  })

  it('shows the opening of each result, keeps what to do next, and keeps the rest folded on the page', () => {
    expect(markdown).toContain('- row-0 — Built the page and pushed it.')
    expect(markdown).not.toContain('TAIL')
    expect(markdown).toContain('Next: Free some memory, then resume the branch.')
    expect(markdown.length).toBeLessThan(5_000)
    expect(html).toContain('TAIL')
    expect(html.indexOf('<details')).toBeLessThan(html.indexOf('TAIL'))
    expect(html).toContain('<summary>Finished (12)</summary>')
  })
})

describe('a report that opens with the word Blocked', () => {
  const unchecked: RecapData['ran'][number] = { ...report('stuck-row', ''), completion: {
    kind: 'unchecked', at: instant(AT), outcome: 'Blocked. No access.', next: 'Ask for access.', problems: [{ kind: 'missing-self-check' }] } }
  const landed = (more: object) => ({ task: taskId('stuck-row'), outcome: 'Blocked. No access.', next: null, ...more })

  it.each([
    ['an unchecked task', [unchecked], [], 'missing-self-check. Blocked. No access. Next: Ask for access.'],
    ['an unchecked task that landed blocked', [unchecked], [landed({ blocked: true })], 'missing-self-check. Blocked. No access. Next: Ask for access.'],
    ['a task finished elsewhere', [], [landed({ elsewhere: true })], 'Finished elsewhere. Blocked. No access.'],
    ['a finished task', [report('stuck-row', 'Blocked: No access.')], [], 'Blocked. No access.'],
    ['a blocked task', [report('stuck-row', 'Blocked. No access.')], [landed({ blocked: true })], 'Blocked. No access.'],
    ['a blocked task finished elsewhere', [report('stuck-row', 'Blocked. No access.')], [landed({ blocked: true, elsewhere: true })], 'Finished elsewhere. Blocked. No access.'],
    ['a report of that word alone', [report('stuck-row', 'Blocked.', 'Ask for access.')], [landed({ blocked: true })], 'Blocked. Next: Ask for access.'],
  ] as const)('says it once, with the reason beside it, for %s', (_case, ran, present, text) => {
    const { markdown } = renderRecap({ ...night, ran, facts: { ...night.facts, present } })
    expect(markdown.split('\n').filter(line => line.startsWith('- stuck-row — ') && !line.includes('Unmeasured'))).toEqual([`- stuck-row — ${text}`])
  })
})

describe('the note under a recap with rows cut short', () => {
  const short = { ...night, settled: null, undelivered: [], facts: { ...night.facts, present: [] } }

  it('claims only some rows, and keeps the run name from being read as a tag', () => {
    const { markdown } = renderRecap({ ...short, ran: [report('row-1', 'Built the page.'), report('row-2', long)] })
    expect(markdown.trimEnd().split('\n').at(-1)).toBe(
      'Some rows above are cut short. The recap page holds the full text: `positronic recap <run> --path`')
    expect(markdown.replace(/`[^`]*`/g, '')).not.toContain('<')
  })

  it('is absent when every row is whole', () => {
    expect(renderRecap({ ...short, ran: [report('row-1', 'Built the page.')] }).markdown).not.toContain('cut short')
  })
})

describe('the finished count over the rows under Finished', () => {
  const unchecked: RecapData['ran'][number] = { ...report('unproved-row', 'Wrote the page.'),
    completion: { kind: 'unchecked', at: instant(AT), outcome: 'Wrote the page.', next: null, problems: [{ kind: 'missing-self-check' }] } }
  const closedByHand: RecapData['ran'][number] = { ...report('closed-row', ''),
    completion: { kind: 'abandoned', at: instant(AT), why: 'already-finished', lastSignal: { kind: 'went-working', at: instant(AT) } } }
  const landed = (task: string, more: object = {}) => ({ task: taskId(task), outcome: 'Did the work.', next: null, ...more })
  const own = [report('row-1', 'Built the page.'), report('row-2', 'Built the form.')]

  it.each([
    ['an unchecked task', [...own, unchecked], [], 2, 1],
    ['a blocked task the run never started', own, [landed('away-row', { elsewhere: true, blocked: true })], 2, 1],
    ['a blocked task of its own', [...own, report('stuck-row', 'Blocked.')], [landed('stuck-row', { blocked: true })], 2, 1],
    ['a task closed after its report came in', [...own, closedByHand], [landed('closed-row')], 2, 1],
    ['a task finished elsewhere', own, [landed('away-row', { elsewhere: true })], 3, 0],
  ] as const)('agree with %s', (_case, ran, present, finished, failed) => {
    const { markdown } = renderRecap({ ...night, ran, broke: [], refusedRows: [], undelivered: [],
      counts: { ...night.counts, finished: ran.filter(r => r.completion.kind === 'finished').length },
      facts: { ...night.facts, present } })
    const rows = markdown.split('## Finished\n\n')[1]!.split('\n\n')[0]!.split('\n')
    expect(rows).toHaveLength(finished)
    expect(markdown.split('\n')[0]).toBe(`# ${finished} finished · ${failed ? `${failed} blocked or failed · ` : ''}1 queued · 11 awaiting your decision`)
  })
})

describe('recap over receipts written before there were pages', () => {
  const receipt = async (run: string, outcome: string, seconds: number) => {
    const path = join(instanceState(), 'recaps', `${run}.json`)
    await mkdir(join(instanceState(), 'recaps'), { recursive: true })
    await writeFile(path, JSON.stringify({ ...night, ran: [report(run + '-row', outcome)], facts: { ...night.facts, present: [] } }))
    await utimes(path, seconds, seconds)
  }
  const recap = async (...args: string[]) => {
    vi.stubEnv('XDG_STATE_HOME', stateHome())
    vi.stubEnv('POSITRONIC_INSTANCE', 'nova')
    return recapCommand(args)
  }

  it('renders the newest receipt, or the one named, and writes the page asked for', async () => {
    await receipt('monday', 'Monday work landed.', 1000)
    await receipt('tuesday', 'Tuesday work landed.', 2000)

    expect((await recap()).stdout).toContain('Tuesday work landed.')
    expect((await recap('monday')).stdout).toContain('Monday work landed.')
    const page = await recap('--path')
    expect(page.stdout).toBe(join(instanceState(), 'recaps', 'tuesday.html') + '\n')
    expect(await readFile(page.stdout.trim(), 'utf8')).toContain('Tuesday work landed.')
    expect((await recap('friday')).code).toBe(1)
  })

  it.each(['md', 'html'])('still shows the newest run after the %s page of an older one is opened', async extension => {
    const flags = extension === 'html' ? ['--path'] : []
    await receipt('monday', 'Monday work landed.', 1000)
    await receipt('tuesday', 'Tuesday work landed.', 2000)
    const shown = async (...args: string[]) => {
      const { stdout } = await recap(...args, ...flags)
      return flags.length ? readFile(stdout.trim(), 'utf8') : stdout
    }

    expect(await shown()).toContain('Tuesday work landed.')
    expect(await shown('monday')).toContain('Monday work landed.')
    expect(await shown()).toContain('Tuesday work landed.')
    // A page rewritten later is no newer than its run either.
    expect(await shown('tuesday')).toContain('Tuesday work landed.')
    await utimes(join(instanceState(), 'recaps', `monday.${extension}`), 9_999_999_999, 9_999_999_999)
    expect(await shown()).toContain('Tuesday work landed.')
  })

  it('prefers a newer receipt over an older run that has a page', async () => {
    await receipt('monday', 'Monday work landed.', 1000)
    const old = join(instanceState(), 'recaps', 'monday.md')
    await writeFile(old, '# Monday page\n')
    await utimes(old, 1000, 1000)
    expect((await recap()).stdout).toBe('# Monday page\n')
    await receipt('tuesday', 'Tuesday work landed.', 2000)

    expect((await recap()).stdout).toContain('Tuesday work landed.')
  })

  it('says so plainly when a receipt cannot be read as one', async () => {
    await mkdir(join(instanceState(), 'recaps'), { recursive: true })
    await writeFile(join(instanceState(), 'recaps', 'torn.json'), '{"counts":')

    expect(await recap()).toMatchObject({ code: 1, stderr: 'The recap receipt for torn cannot be read\n' })
  })
})
