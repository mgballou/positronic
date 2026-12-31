/**
 * Three ways a row that holds no work still held a seat in the next run:
 * a run whose daemon died, one pane counted twice, and a row whose pool had no budget left.
 */

import { mkdir, mkdtemp, readdir, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, expect, it } from 'vitest'

import type { IntegrationAdapter } from '../../../packages/deciding/src/integration-adapter.js'
import { QUEUE_FILE_SOURCE, absPath, dollars, instant, mins, runId, taskId } from '../../../packages/deciding/src/index.js'
import { machineLocks } from '../../../packages/locks/src/index.js'
import { FileEventLog } from '../../../packages/store/src/file-event-log.js'
import { questions, writeConfig } from '../../cli/src/install-config.js'
import { settleCommand } from '../../cli/src/settle-command.js'
import { legacyDoneDir } from '../src/queue-loader.js'
import { boot } from '../src/main.js'
import type { BootDependencies } from '../src/main.js'
import { trustCodexCwds } from './support/codex-trust.js'

type Session = Awaited<ReturnType<typeof boot>>
type Pools = NonNullable<Awaited<ReturnType<typeof questions>>['pools']>

const NOW = 1_800_000_000_000
const scratches: string[] = []
afterEach(async () => { await Promise.all(scratches.splice(0).map((path) => rm(path, { recursive: true, force: true }))) })

async function fixture(options: { readonly pools: Pools; readonly concurrency?: number; readonly dependencies?: BootDependencies }) {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-seat-faults-'))
  scratches.push(scratch)
  const home = join(scratch, 'home'), folder = join(scratch, 'instance'), state = join(scratch, 'state')
  await Promise.all([mkdir(home), mkdir(folder)])
  const answers = ['nova', folder, 'codex', '', '']
  const config = await questions(async () => answers.shift()!, home)
  const seats = options.concurrency === undefined ? {} : { concurrency: options.concurrency }
  config.lanes.push(
    { name: 'night', at: '23:00', until: '08:00', on: true, ...seats },
    { name: 'noon', at: '12:00', until: '16:00', on: true, ...seats },
  )
  config.pools = options.pools
  await writeConfig(config)
  await trustCodexCwds(config.roots.codex, folder)
  const starts: string[] = []
  const adapter: IntegrationAdapter = {
    async start(request) { starts.push(request.name ?? ''); return { runner: `fake:${request.name}` } },
    readiness: () => ({ kind: 'ready' }),
    usage: () => null,
  }
  const stateRoot = join(state, 'positronic')
  const locks = machineLocks({ instance: config.name, root: join(stateRoot, 'machine', 'locks') })
  // `shared` lets two runs of the instance overlap, as a crash and its successor never do but a held pane's old run does.
  const open = (lane: 'night' | 'noon', run: string): Promise<Session> => boot(
    ['--config', folder, '--lane', lane, '--run', run],
    { HOME: home, XDG_STATE_HOME: state },
    {
      locks, instanceClaim: 'shared', now: () => NOW, taskAdapters: { codex: adapter, claude: adapter },
      sendPrompt: async () => undefined, hasTaskPane: async () => false,
      observePane: async () => ({ kind: 'open', screen: 'working on the task' }),
      probeHarness: async () => { throw new Error('synthetic Herdr remains unavailable') },
      ...options.dependencies,
    },
  )
  const add = (session: Session, id: string, agent: { kind: 'codex' | 'claude'; pool: string; model?: string }) => session.log.append({
    kind: 'queue.edited', at: session.now,
    edit: { kind: 'add', task: {
      id: taskId(id), budget: dollars(1), minutes: mins(15), lock: null, cwd: absPath(folder), brief: `work in ${id}`, agent: agent.kind === 'codex' ? { model: 'gpt-5.5', ...agent } : agent,
    }, origin: { kind: 'human', via: 'cli' } },
    outcome: { kind: 'applied' }, origin: { kind: 'source', source: QUEUE_FILE_SOURCE }, causedBy: null,
  })
  const eventsOf = async (run: string) => {
    const log = await FileEventLog.open(absPath(stateRoot + '/nova'), runId(run))
    try { return await log.events() } finally { await log.close() }
  }
  const settle = (run: string) => settleCommand(['--folder', folder, '--run', run], { HOME: home, XDG_STATE_HOME: state }, () => NOW)
  return { open, add, starts, eventsOf, settle, state, folder }
}

const startsIn = (decision: { readonly commands: readonly { readonly kind: string; readonly task?: unknown }[] }): string[] =>
  decision.commands.flatMap((command) => command.kind === 'start-task' ? [String(command.task)] : [])

it('holds no seat for a run whose daemon died', async () => {
  const { open, add, starts } = await fixture({ pools: { codex: { concurrency: 1 } } })
  const crashed = await open('night', 'crashed-run')
  await add(crashed, 'orphan', { kind: 'codex', pool: 'codex' })
  expect(await crashed.dispatch(await crashed.nextDecision())).toBe('dispatched')
  await crashed.close() // a daemon that dies writes no `run.ended`; closing is the same to the log and the claim

  const next = await open('night', 'next-run')
  try {
    await add(next, 'fresh', { kind: 'codex', pool: 'codex' })
    const decision = await next.nextDecision()
    expect(startsIn(decision)).toEqual(['fresh'])
    expect(await next.dispatch(decision)).toBe('dispatched')
    expect(starts).toEqual(['orphan', 'fresh'])
  } finally {
    await next.close()
  }
})

it.each(['released', 'held'])('starts a row at a total cap of five with five completed sibling panes and a %s claim', async (claim) => {
  const { open, add, starts, folder, eventsOf } = await fixture({ concurrency: 5, pools: { codex: { concurrency: 10 } } })
  const old = await open('night', 'old-run')
  const agent = { kind: 'codex', pool: 'codex' } as const
  const rows = Array.from({ length: 5 }, (_, i) => `row-${i}`)
  const done = legacyDoneDir(folder)
  const finish = async (task: string, at: number) => {
    const file = join(done, `${task}.json`)
    await writeFile(file, JSON.stringify({ task, status: 'done', finished_at: new Date(at).toISOString(), outcome: 'finished' }))
    await utimes(file, new Date(at), new Date(at))
  }
  try {
    for (const row of rows) await add(old, row, agent)
    expect(await old.dispatch(await old.nextDecision())).toBe('dispatched')
    expect(starts).toEqual(rows)
    await mkdir(done, { recursive: true })
    if (claim === 'released') {
      await old.close()
      for (const row of rows) await finish(row, NOW + 1000)
    }
    const next = await open('noon', 'next-run')
    try {
      await add(next, 'fresh', agent)
      if (claim === 'held') {
        for (const row of rows) await finish(row, NOW - 1000)
        expect(startsIn(await next.nextDecision())).toEqual([])
        const torn = join(done, 'row-0.json')
        await writeFile(torn, '{')
        await utimes(torn, new Date(NOW + 1000), new Date(NOW + 1000))
        expect(startsIn(await next.nextDecision())).toEqual([])
        // Only the files change between decisions. The sibling log stays cached.
        for (const row of rows) await finish(row, NOW + 1000)
      }
      const decision = await next.nextDecision()
      expect(startsIn(decision)).toEqual(['fresh'])
      expect(await next.dispatch(decision)).toBe('dispatched')
      expect(starts).toEqual([...rows, 'fresh'])
      const events = await eventsOf('old-run')
      expect(events.filter((event) => event.kind === 'task.started')).toHaveLength(5)
      expect(events.some((event) => event.kind === 'run.ended' || event.kind === 'sentinel.seen')).toBe(false)
    } finally {
      await next.close()
    }
  } finally {
    await old.close()
  }
})

it.each(['selection', 'dispatch'])('keeps a held sibling seat with a dangling canonical sentinel during %s', async (stage) => {
  const { open, add, starts, folder, state, eventsOf } = await fixture({ concurrency: 1, pools: { codex: { concurrency: 2 } } })
  const old = await open('night', 'old-run')
  const agent = { kind: 'codex', pool: 'codex' } as const
  try {
    await add(old, 'row', agent)
    expect(await old.dispatch(await old.nextDecision())).toBe('dispatched')
    const done = legacyDoneDir(folder)
    await mkdir(done, { recursive: true })
    const legacy = join(done, 'row.json')
    const finishedAt = new Date(NOW + 1000)
    await writeFile(legacy, JSON.stringify({ task: 'row', status: 'done', finished_at: finishedAt.toISOString(), outcome: 'finished' }))
    await utimes(legacy, finishedAt, finishedAt)
    const sentinels = join(state, 'positronic', 'nova', 'sentinels')
    await mkdir(sentinels, { recursive: true })
    const canonical = join(sentinels, 'row.json')

    const next = await open('noon', 'next-run')
    try {
      await add(next, 'fresh', agent)
      const proposed = stage === 'dispatch' ? await next.nextDecision() : undefined
      if (proposed !== undefined) expect(startsIn(proposed)).toEqual(['fresh'])
      await symlink('missing.json', canonical)
      if (proposed === undefined) {
        expect(startsIn(await next.nextDecision())).toEqual([])
      } else {
        expect(await next.dispatch(proposed)).toBe('deferred')
      }
      expect(starts).toEqual(['row'])

      await rm(canonical)
      const decision = await next.nextDecision()
      expect(startsIn(decision)).toEqual(['fresh'])
      expect(await next.dispatch(decision)).toBe('dispatched')
      expect(starts).toEqual(['row', 'fresh'])
      expect((await eventsOf('old-run')).some((event) => event.kind === 'sentinel.seen')).toBe(false)
    } finally {
      await next.close()
    }
  } finally {
    await old.close()
  }
})

it('settles a run no daemon holds as crashed, once, and leaves a live run alone', async () => {
  const { open, settle, eventsOf, state } = await fixture({ pools: { codex: { concurrency: 1 } } })
  const crashed = await open('night', 'crashed-run')
  const live = await open('noon', 'live-run')
  try {
    await crashed.close()
    const refused = await settle('live-run')
    expect(refused.code).not.toBe(0)
    expect(refused.stderr).toContain('held by a live daemon')
    expect((await eventsOf('live-run')).some((event) => event.kind === 'run.ended')).toBe(false)

    expect(await settle('crashed-run')).toMatchObject({ code: 0, stdout: expect.stringContaining('ended as crashed') })
    expect((await eventsOf('crashed-run')).findLast((event) => event.kind === 'run.ended')).toMatchObject({ outcome: 'crashed' })

    const again = await settle('crashed-run')
    expect(again).toMatchObject({ code: 0, stdout: expect.stringContaining('already ended') })
    expect((await eventsOf('crashed-run')).filter((event) => event.kind === 'run.ended')).toHaveLength(1)
    expect((await settle('no-such-run')).code).not.toBe(0)
    expect(await readdir(join(state, 'positronic', 'nova', 'runs'))).not.toContain('no-such-run')
  } finally {
    await live.close()
  }
})

it('counts a task adopted into a pane another run already holds once', async () => {
  const { open, add } = await fixture({ concurrency: 3, pools: { codex: { concurrency: 2 } } })
  const old = await open('noon', 'old-run')
  const successor = await open('night', 'new-run')
  try {
    await add(old, 'rerun', { kind: 'codex', pool: 'codex' })
    expect(await old.dispatch(await old.nextDecision())).toBe('dispatched')
    const pane = (await old.log.events()).find((event) => event.kind === 'task.started')
    if (pane?.kind !== 'task.started') throw new Error('the old run did not start its row')

    await add(successor, 'rerun', { kind: 'codex', pool: 'codex' })
    await successor.log.append({ kind: 'task.adopted', at: successor.now, task: taskId('rerun'), pane: pane.pane, origin: { kind: 'schedule' }, causedBy: null })
    await add(successor, 'other', { kind: 'codex', pool: 'codex' })

    expect(startsIn(await successor.nextDecision())).toEqual(['other'])
  } finally {
    await Promise.all([old.close(), successor.close()])
  }
})

/** A night lane over a `codex` pool whose budget is spent and an open `claude` pool. */
async function spentCodex(reads: string[] = [], concurrency = 2) {
  return fixture({
    concurrency,
    pools: { codex: { concurrency: 4, budget: { shape: 'window', ceilingPct: 95 } }, claude: { concurrency: 4 } },
    dependencies: {
      readPoolBudget: async (pool) => {
        if (pool !== 'codex') return { kind: 'not-required' }
        reads.push(pool)
        return { kind: 'reading', percent: 99, readAt: instant(NOW), resetsAt: instant(NOW + 3_600_000) }
      },
    },
  })
}

const refusalsIn = (events: readonly { readonly kind: string; readonly row?: unknown }[]): string[] =>
  events.flatMap((event) => event.kind === 'queue.rowRefused' ? [String(event.row)] : [])

it('starts Claude in the same decision when two Codex refusals would fill a lane with three running', async () => {
  const reads: string[] = []
  const { open, add, starts } = await spentCodex(reads, 5)
  const session = await open('night', 'night-run')
  try {
    const running = ['active-1', 'active-2', 'active-3']
    for (const id of running) await add(session, id, { kind: 'claude', pool: 'claude' })
    expect(await session.dispatch(await session.nextDecision())).toBe('dispatched')
    expect(starts).toEqual(running)

    for (const id of ['spent-1', 'spent-2']) await add(session, id, { kind: 'codex', pool: 'codex' })
    await add(session, 'open', { kind: 'claude', pool: 'claude' })

    const decision = await session.nextDecision()
    expect(session.state.concurrency).toBe(5)
    expect(reads).toHaveLength(2)
    expect(session.state.running).toHaveLength(3)
    expect((await session.log.events()).filter((event) => event.kind === 'queue.rowRefused')).toMatchObject([
      { row: 'spent-1', why: 'pool-budget-reached' },
      { row: 'spent-2', why: 'pool-budget-reached' },
    ])
    expect(startsIn(decision)).toEqual(['open'])
    expect(await session.dispatch(decision)).toBe('dispatched')
    expect(starts).toEqual([...running, 'open'])
  } finally {
    await session.close()
  }
})

it.each([
  ['fill its seats', ['spent-1', 'spent-2', 'open-1', 'open-2']],
  ['outnumber its seats', ['spent-1', 'spent-2', 'spent-3', 'spent-4', 'open-1', 'open-2']],
  ['sit between open rows', ['spent-1', 'open-1', 'spent-2', 'spent-3', 'spent-4', 'open-2']],
])('starts the open rows to the lane cap when rows of a spent pool %s', async (_shape, queue) => {
  const { open, add } = await spentCodex()
  const session = await open('night', 'night-run')
  try {
    for (const id of queue) {
      const pool = id.startsWith('spent') ? 'codex' : 'claude'
      await add(session, id, { kind: pool, pool })
    }

    expect(startsIn(await session.nextDecision())).toEqual(['open-1', 'open-2'])
  } finally {
    await session.close()
  }
})

it('asks about each row once when every row is refused, and logs each refusal once', async () => {
  const reads: string[] = []
  const { open, add } = await spentCodex(reads)
  const session = await open('night', 'night-run')
  const queue = Array.from({ length: 7 }, (_, index) => `spent-${index + 1}`)
  try {
    for (const id of queue) await add(session, id, { kind: 'codex', pool: 'codex' })

    expect(startsIn(await session.nextDecision())).toEqual([])
    expect(reads).toHaveLength(queue.length)
    expect(startsIn(await session.nextDecision())).toEqual([])
    expect(reads).toHaveLength(2 * queue.length)
    expect(refusalsIn(await session.log.events())).toEqual(queue)
  } finally {
    await session.close()
  }
})

it('does not walk the queue when another run holds every seat of the lane', async () => {
  const { open, add } = await fixture({ concurrency: 1, pools: { codex: { concurrency: 4 } } })
  const old = await open('noon', 'old-run')
  const successor = await open('night', 'new-run')
  try {
    await add(old, 'held', { kind: 'codex', pool: 'codex' })
    expect(await old.dispatch(await old.nextDecision())).toBe('dispatched')
    for (const id of ['row-1', 'row-2', 'row-3']) await add(successor, id, { kind: 'codex', pool: 'codex' })

    expect(startsIn(await successor.nextDecision())).toEqual([])
    expect(refusalsIn(await successor.log.events())).toEqual(['row-1'])
  } finally {
    await Promise.all([old.close(), successor.close()])
  }
})
