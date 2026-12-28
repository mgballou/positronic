import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { expect, it } from 'vitest'

import { instant, measuredTotal, paneId, recapDataFor, taskId } from '../../../packages/deciding/src/index.js'
import { taskReading, taskSpendFor } from '../src/task-spend.js'
import { limitDaemon } from './fixtures/limit-daemon.js'

const start = '2026-12-12T01:00:00-05:00'
const at = instant(Date.parse(start))
const event = { at, origin: { kind: 'schedule' as const }, causedBy: null, task: taskId('row') }

it('recovers a closed pane from the log and records only increases across a restart', async () => {
  const fx = await limitDaemon('spend', { at: start, kind: 'claude' })
  let session = await fx.open()
  try {
    const dir = join(fx.home, '.claude', 'statusline')
    await mkdir(dir, { recursive: true })
    const drop = (total: number) => writeFile(join(dir, 'w1-p1.json'), JSON.stringify({
      session_id: 'test', cost: { total_cost_usd: total }, model: { id: 'last' },
    }))
    await fx.add('row')
    await session.readInputs()
    await session.log.append({ ...event, kind: 'task.started', pane: paneId('w1:p1') })
    await session.log.append({ ...event, kind: 'task.abandoned', why: 'pane-closed', lastSignal: { kind: 'went-working', at } })
    await drop(3.1)
    await session.observeTasks()
    expect(recapDataFor(session.state).ran[0]).toMatchObject({
      spend: { kind: 'measured', dollars: 3.1, from: 'pane' }, spendLine: '$3.10 total',
    })
    await session.close()
    session = await fx.open()
    await writeFile(join(dir, 'w1-p1.json'), JSON.stringify({
      session_id: 'replacement', cost: { total_cost_usd: 7 },
    }))
    await session.observeTasks()
    expect(recapDataFor(session.state).ran[0]?.spend).toMatchObject({ dollars: 3.1 })
    for (const amount of [3.1, 2, 4, 4]) {
      await drop(amount)
      await session.observeTasks()
    }
    expect((await fx.events(session)).filter(e => e.kind === 'cost.measured')).toHaveLength(2)
    expect(recapDataFor(session.state).ran[0]?.spend).toMatchObject({ dollars: 4 })
  } finally {
    await session.close()
    await fx.close()
  }
})

it('keeps per-model tokens without inventing dollars, then accepts a late total', async () => {
  const fx = await limitDaemon('tokens', { at: start, kind: 'claude' })
  let session = await fx.open()
  try {
    const dir = join(fx.home, '.claude', 'statusline')
    await mkdir(dir, { recursive: true })
    const drop = (more = {}) => writeFile(join(dir, 'w2-p1.json'), JSON.stringify({
      session_id: 'test', modelUsage: {
        alpha: { inputTokens: 10, outputTokens: 2 },
        beta: { inputTokens: 3, outputTokens: 1 },
      }, ...more,
    }))
    await fx.add('row')
    await session.readInputs()
    await session.log.append({ ...event, kind: 'task.adopted', pane: paneId('w2:p1') })
    await session.log.append({ ...event, kind: 'task.abandoned', why: 'pane-closed', lastSignal: { kind: 'went-working', at } })
    await drop()
    await session.observeTasks()
    await session.observeTasks()
    expect(recapDataFor(session.state).ran[0]).toMatchObject({
      spend: { kind: 'unmeasured', why: 'No valid session dollar total', models: [
        { model: 'alpha', inputTokens: 10, outputTokens: 2 },
        { model: 'beta', inputTokens: 3, outputTokens: 1 },
      ] },
    })
    await session.close()
    session = await fx.open()
    await drop({ cost: { total_cost_usd: 2 }, modelUsage: { alpha: { costUSD: 0.5 }, beta: { costUSD: 1.5 } } })
    await session.observeTasks()
    expect(recapDataFor(session.state).ran[0]?.spendLine).toBe('$2.00 total (alpha $0.50 10 input tokens 2 output tokens, beta $1.50 3 input tokens 1 output tokens)')
    expect(recapDataFor(session.state).ran[0]?.spend?.models).toMatchObject([
      { model: 'alpha', inputTokens: 10, outputTokens: 2, dollars: 0.5 },
      { model: 'beta', inputTokens: 3, outputTokens: 1, dollars: 1.5 },
    ])
    await drop({ modelUsage: { alpha: { inputTokens: 8, outputTokens: 4 } } })
    await session.observeTasks()
    await session.observeTasks()
    expect(recapDataFor(session.state).ran[0]?.spend).toMatchObject({
      dollars: 2, models: [
        { model: 'alpha', inputTokens: 10, outputTokens: 4, dollars: 0.5 },
        { model: 'beta', inputTokens: 3, outputTokens: 1, dollars: 1.5 },
      ],
    })
    expect((await fx.events(session)).filter(e => e.kind === 'cost.measured')).toHaveLength(3)
  } finally {
    await session.close()
    await fx.close()
  }
})

it('labels cumulative token counts as totals even with a current model', () => {
  expect(taskReading(JSON.stringify({
    model: { id: 'last' }, context_window: { total_input_tokens: 42, total_output_tokens: 7 },
  }), 'claude', at)).toEqual({
    kind: 'unmeasured', why: 'No valid session dollar total',
    models: [{ model: null, inputTokens: 42, outputTokens: 7 }],
  })
})

it('sums known model costs and gives a sufficient reported session total priority', () => {
  for (const runner of ['codex', 'pi', 'cursor', 'copilot', 'agy']) {
    expect(taskReading(JSON.stringify({ modelUsage: { alpha: { inputTokens: 10 } } }), runner, at))
      .toMatchObject({ kind: 'unmeasured', runner, models: [{ model: 'alpha', inputTokens: 10 }] })
  }
  const modelUsage = { a: { costUSD: 1 }, b: { costUSD: 2 } }
  expect(taskReading(JSON.stringify({ modelUsage }), 'claude', at)).toMatchObject({ dollars: 3 })
  expect(taskReading(JSON.stringify({ modelUsage, session_id: 'test', cost: { total_cost_usd: 4 } }), 'claude', at))
    .toMatchObject({ dollars: 4 })
  expect(taskReading(JSON.stringify({ modelUsage: { ...modelUsage, c: { costUSD: -1 } } }), 'claude', at))
    .toMatchObject({ kind: 'measured', dollars: 3, lowerBound: true })
})

it.each(['task.started', 'task.adopted'] as const)('rejects a stale session on a reused pane after %s', async kind => {
  const fx = await limitDaemon('reuse', { at: start, kind: 'claude' })
  let session = await fx.open()
  try {
    const dir = join(fx.home, '.claude', 'statusline')
    await mkdir(dir, { recursive: true })
    const pane = paneId('w3:p1')
    const drop = (id: string, total: number) => writeFile(join(dir, 'w3-p1.json'), JSON.stringify({
      session_id: id, cost: { total_cost_usd: total },
    }))
    const finish = (task: ReturnType<typeof taskId>) => session.log.append({
      ...event, task, kind: 'task.abandoned', why: 'pane-closed', lastSignal: { kind: 'went-working', at },
    })
    await fx.add('row')
    await session.readInputs()
    await session.log.append({ ...event, kind: 'task.started', pane })
    await finish(event.task)
    await drop('first', 3.1)
    await session.observeTasks()
    await session.close()
    session = await fx.open()
    const second = taskId('second')
    await fx.add(second)
    await session.readInputs()
    await session.log.append({ ...event, task: second, kind, pane })
    await finish(second)
    await session.observeTasks()
    expect(session.state.spend.find(row => row.task === second)?.spend.kind).toBe('unmeasured')
    await drop('second', 5)
    await session.observeTasks()
    expect(session.state.spend.find(row => row.task === second)?.spend).toMatchObject({ dollars: 5 })
    expect(session.state.spend.find(row => row.task === event.task)?.spend).toMatchObject({ dollars: 3.1 })
  } finally {
    await session.close()
    await fx.close()
  }
})

it('shares live ownership with resolved readings across restart and pane replacement', async () => {
  const fx = await limitDaemon('live-spend', { at: start, kind: 'claude' })
  const session = await fx.open()
  try {
    const first = paneId('w4:p1')
    const replacement = paneId('w5:p1')
    const second = taskId('second')
    let payload = ''
    const drop = (id: string, total: number) => { payload = JSON.stringify({
      session_id: id, cost: { total_cost_usd: total },
    }) }
    await fx.add('row')
    await fx.add(second)
    await session.readInputs()
    await session.log.append({ ...event, kind: 'task.started', pane: first })
    const meter = () => taskSpendFor(session.log, async () => payload)
    drop('first', 3)
    expect(await meter().liveDollars(event.task, first, 'claude', at)).toBe(3)
    drop('unexpected', 7)
    expect(await meter().liveDollars(event.task, first, 'claude', at)).toBe(3)
    await session.log.append({ ...event, task: second, kind: 'task.adopted', pane: first })
    drop('first', 4)
    expect(await meter().liveDollars(second, first, 'claude', at)).toBeNull()
    await session.log.append({ ...event, kind: 'task.abandoned', why: 'pane-closed', lastSignal: { kind: 'went-working', at } })
    await session.observeTasks()
    expect(session.state.spend.find(row => row.task === event.task)?.spend).toMatchObject({ dollars: 3 })
    expect(session.state.spend.find(row => row.task === second)?.spend.kind).toBe('unmeasured')
    await session.log.append({ ...event, kind: 'task.adopted', pane: replacement })
    expect(await meter().liveDollars(event.task, replacement, 'claude', at)).toBeNull()
    drop('replacement', 2)
    expect(await meter().liveDollars(event.task, replacement, 'claude', at)).toBe(2)
    expect((await fx.events(session)).filter(e => e.kind === 'cost.measured').filter(e => e.task === event.task)
      .map(e => e.session)).toEqual(['first', 'replacement'])
  } finally {
    await session.close()
    await fx.close()
  }
})

it.each(['live', 'resolved'])('totals sparse model costs first sampled while %s', async phase => {
  const fx = await limitDaemon('sparse-spend', { at: start, kind: 'claude' })
  const session = await fx.open()
  try {
    const pane = paneId('w6:p1')
    const dir = join(fx.home, '.claude', 'statusline')
    await mkdir(dir, { recursive: true })
    let payload = ''
    const drop = async (modelUsage: object, total?: number) => {
      payload = JSON.stringify({
        session_id: 'sparse', modelUsage,
        ...(total === undefined ? {} : { cost: { total_cost_usd: total } }),
      })
      await writeFile(join(dir, 'w6-p1.json'), payload)
    }
    const meter = () => taskSpendFor(session.log, async () => payload)
    await fx.add('row')
    await session.readInputs()
    await session.log.append({ ...event, kind: 'task.started', pane })
    const finish = () => session.log.append({
      ...event, kind: 'task.abandoned', why: 'pane-closed', lastSignal: { kind: 'went-working', at },
    })
    if (phase === 'resolved') await finish()
    const total = async () => {
      if (phase === 'live') return meter().liveDollars(event.task, pane, 'claude', at)
      await session.observeTasks()
      const spend = recapDataFor(session.state).ran[0]?.spend
      return spend?.kind === 'measured' ? spend.dollars : null
    }
    const totals = []
    for (const usage of [
      { a: { inputTokens: 10 }, b: { inputTokens: 3 } },
      { a: { costUSD: 1 } },
      { b: { costUSD: 2 } },
    ]) {
      await drop(usage)
      totals.push(await total())
    }
    expect(totals).toEqual([null, 1, 3])

    if (phase === 'live') await finish()
    await drop({ a: { costUSD: 2 } })
    await session.observeTasks()
    expect(recapDataFor(session.state).ran[0]?.spendLine).toBe('$4.00 total (a $2.00 10 input tokens, b $2.00 3 input tokens)')

    await drop({ a: { costUSD: 3 } }, 2)
    await session.observeTasks()
    expect(recapDataFor(session.state).ran[0]?.spend).toMatchObject({ dollars: 4, lowerBound: true })
    expect(measuredTotal(session.state)).toBeNull()
    await drop({ b: { costUSD: 4 } }, 1)
    await session.observeTasks()
    expect(recapDataFor(session.state).ran[0]?.spend).toMatchObject({ dollars: 4, lowerBound: true })
    await drop({ b: { costUSD: 5 } })
    await session.observeTasks()
    expect(recapDataFor(session.state).ran[0]?.spend).toMatchObject({ dollars: 8 })
    await drop({}, 9)
    await session.observeTasks()
    expect(recapDataFor(session.state).ran[0]?.spend).toMatchObject({ dollars: 9 })
    expect(recapDataFor(session.state).ran[0]?.spend).not.toHaveProperty('lowerBound')
    expect(measuredTotal(session.state)).toBe(9)
  } finally {
    await session.close()
    await fx.close()
  }
})

it('ignores empty and whitespace-only model names', () => {
  const modelUsage = { '': { costUSD: 9 }, '  ': { inputTokens: 20 }, alpha: { costUSD: 3 } }
  const spend = taskReading(JSON.stringify({ modelUsage }), 'claude', at)
  expect(spend).toMatchObject({ kind: 'measured', dollars: 3, models: [{ model: 'alpha', dollars: 3 }] })
  expect(spend).not.toHaveProperty('lowerBound')
})

it.each([
  { name: 'a second model first reports tokens only', samples: [
    { alpha: { costUSD: 3 } },
    { beta: { inputTokens: 1 } },
    { beta: { costUSD: 1 } },
  ], totals: [3, 3, 4], bounds: [false, true, false] },
  { name: 'the session goes from one model to three and back', samples: [
    { alpha: { costUSD: 3 } },
    { alpha: { costUSD: 2 }, beta: { costUSD: 1 }, gamma: { inputTokens: 1 } },
    { alpha: { costUSD: 4 } },
    { gamma: { costUSD: 2 } },
    { alpha: { costUSD: 1 } },
  ], totals: [3, 4, 5, 7, 7], bounds: [false, true, true, false] },
])('keeps a cumulative total when $name', async ({ samples, totals, bounds }) => {
  const fx = await limitDaemon('switch-models', { at: start, kind: 'claude' })
  const session = await fx.open()
  try {
    const pane = paneId('w7:p1')
    await fx.add('row')
    await session.readInputs()
    await session.log.append({ ...event, kind: 'task.started', pane })
    let payload = ''
    const meter = taskSpendFor(session.log, async () => payload)
    const observed = []
    for (const modelUsage of samples) {
      payload = JSON.stringify({ session_id: 'switching', modelUsage })
      meter.startTick()
      observed.push(await meter.liveDollars(event.task, pane, 'claude', at))
    }
    expect(observed).toEqual(totals)
    const readings = (await fx.events(session)).flatMap(e => e.kind === 'cost.measured' ? [e.spend] : [])
    // The final smaller report adds no information and needs no new log record.
    expect(readings.map(spend => 'lowerBound' in spend && spend.lowerBound === true))
      .toEqual(bounds)
  } finally {
    await session.close()
    await fx.close()
  }
})
