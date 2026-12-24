import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { expect, it } from 'vitest'

import { instant, paneId, recapDataFor, taskId } from '../../../packages/deciding/src/index.js'
import { taskReading } from '../src/task-spend.js'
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
  const session = await fx.open()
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
    await drop({ cost: { total_cost_usd: 2 }, modelUsage: { alpha: { costUSD: 0.5 }, beta: { costUSD: 1.5 } } })
    await session.observeTasks()
    expect(recapDataFor(session.state).ran[0]?.spendLine).toBe('$2.00 total (alpha $0.50, beta $1.50)')
    expect((await fx.events(session)).filter(e => e.kind === 'cost.measured')).toHaveLength(2)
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

it('only sums a complete breakdown and gives the reported session total priority', () => {
  const modelUsage = { a: { costUSD: 1 }, b: { costUSD: 2 } }
  expect(taskReading(JSON.stringify({ modelUsage }), 'claude', at)).toMatchObject({ dollars: 3 })
  expect(taskReading(JSON.stringify({ modelUsage, session_id: 'test', cost: { total_cost_usd: 4 } }), 'claude', at))
    .toMatchObject({ dollars: 4 })
  expect(taskReading(JSON.stringify({ modelUsage: { ...modelUsage, c: { costUSD: -1 } } }), 'claude', at))
    .toMatchObject({ kind: 'unmeasured' })
  expect(taskReading(null, 'codex', at)).toMatchObject({ kind: 'unmeasured', runner: 'codex' })
})
