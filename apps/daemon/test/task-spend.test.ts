import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { expect, it } from 'vitest'

import { instant, paneId, recapDataFor, taskId } from '../../../packages/deciding/src/index.js'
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
