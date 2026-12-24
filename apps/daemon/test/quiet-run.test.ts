import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { clockFace, instant, paneId, percent } from '../../../packages/deciding/src/primitives.js'
import { scratchDaemon } from './support/scratch-daemon.js'
import type { ScratchDaemon } from './support/scratch-daemon.js'

/**
 * A waiting row writes its refusal once, so a run that is only waiting writes nothing for
 * hours. The stall check reads gaps in the log, and must not take that silence for a daemon
 * that stopped.
 */
const MINUTE = 60_000

const waiting = (daemon: ScratchDaemon, id: string) => daemon.add({
  id, budget: 1, minutes: 5, lock: null, cwd: daemon.folder, brief: `do ${id}`, agent: { kind: 'claude' },
  preconditions: [{ kind: 'file-exists', glob: join(daemon.scratch, 'marker') }],
})

const phases = async (daemon: ScratchDaemon) =>
  (await daemon.session.log.events()).flatMap((event) => (event.kind === 'phase.entered' ? [event.phase] : []))

async function dispatchingOnAWaitingRow(run: string): Promise<ScratchDaemon> {
  const daemon = await scratchDaemon(run)
  await waiting(daemon, 'first')
  await daemon.session.readInputs()
  await daemon.session.nextDecision()
  await daemon.session.nextDecision()
  expect((await phases(daemon)).at(-1)).toBe('dispatching')
  return daemon
}

describe('a run with only a waiting row, at the daemon entry point', () => {
  it('reads no stall in a quiet log while the daemon keeps deciding', async () => {
    const daemon = await dispatchingOnAWaitingRow('quiet-waiting-run')
    try {
      for (let minute = 0; minute < 40; minute += 1) {
        daemon.advance(MINUTE)
        await daemon.session.nextDecision()
      }
      // One lone line after the quiet spell, as the usage meter writes when a reading changes.
      const now = instant(daemon.clock())
      await daemon.session.log.append({
        kind: 'window.read', at: now,
        readings: [{
          kind: 'reading', percent: percent(20), resetFace: clockFace('3:00am'), readAt: now,
          source: paneId('w1:p1'), paneState: 'working', instrument: 'payload', weekPercent: null,
        }],
      })
      await daemon.session.nextDecision()
      await daemon.session.nextDecision()

      expect(await phases(daemon)).not.toContain('recovering')
      expect((await phases(daemon)).at(-1)).toBe('dispatching')
    } finally {
      await daemon.close()
    }
  })

  it('keeps its waiting rows through a stall, and writes no recap', async () => {
    const daemon = await dispatchingOnAWaitingRow('frozen-run-keeps-rows')
    try {
      await waiting(daemon, 'second')
      await daemon.session.readInputs()
      await daemon.session.nextDecision()

      daemon.advance(40 * MINUTE)
      for (let tick = 0; tick < 6; tick += 1) await daemon.session.nextDecision()

      expect(await phases(daemon)).toContain('recovering')
      expect((await phases(daemon)).at(-1)).toBe('dispatching')
    } finally {
      await daemon.close()
    }
  })

  it('still reads a stall when the daemon itself stopped deciding', async () => {
    const daemon = await dispatchingOnAWaitingRow('frozen-waiting-run')
    try {
      daemon.advance(40 * MINUTE)
      await daemon.session.nextDecision()
      await daemon.session.nextDecision()

      expect(await phases(daemon)).toContain('recovering')
    } finally {
      await daemon.close()
    }
  })
})
