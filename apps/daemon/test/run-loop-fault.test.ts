import { afterEach, expect, it, vi } from 'vitest'

import { absPath } from '../../../packages/deciding/src/primitives.js'
import { runSession } from '../src/run-loop.js'
import { scratchDaemon } from './support/scratch-daemon.js'

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

async function fixture() {
  const daemon = await scratchDaemon('loop-fault')
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
  const close = vi.spyOn(daemon.session, 'close')
  return { ...daemon, stderr, closed: close }
}

it('records a failed input read in the run log and on stderr before closing', async ({ onTestFinished }) => {
  const { session, stderr, closed, close } = await fixture()
  onTestFinished(close)
  vi.spyOn(session, 'readInputs').mockRejectedValue(new Error('input unreadable'))

  expect(await runSession(session, { exitWhenEnded: true })).toBe('failed')
  expect(closed).toHaveBeenCalledOnce()
  expect(await session.log.events()).toContainEqual(expect.objectContaining({
    kind: 'daemon.fault_observed', operation: 'poll', message: 'input unreadable',
  }))
  expect(stderr).toHaveBeenCalledWith(expect.stringContaining('input unreadable'))
})

it('still closes and prints the original error when the fault cannot be appended', async ({ onTestFinished }) => {
  const { session, stderr, closed, close } = await fixture()
  onTestFinished(close)
  vi.spyOn(session, 'readInputs').mockRejectedValue(new Error('read failed'))
  vi.spyOn(session.log, 'append').mockRejectedValue(new Error('log unavailable'))

  expect(await runSession(session)).toBe('failed')
  expect(closed).toHaveBeenCalledOnce()
  expect(stderr).toHaveBeenCalledWith(expect.stringContaining('read failed'))
})

it('reports a rejected heartbeat and releases the claims', async ({ onTestFinished }) => {
  const { session, stderr, closed, close } = await fixture()
  onTestFinished(close)
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  vi.spyOn(session, 'readInputs').mockReturnValue(new Promise(() => {}))
  vi.spyOn(session.runClaim, 'heartbeat').mockRejectedValue(new Error('heartbeat failed'))

  const end = runSession(session)
  await vi.advanceTimersByTimeAsync(30_000)
  expect(await end).toBe('failed')
  expect(closed).toHaveBeenCalledOnce()
  expect(await session.log.events()).toContainEqual(expect.objectContaining({
    kind: 'daemon.fault_observed', operation: 'heartbeat', message: 'heartbeat failed',
  }))
  expect(stderr).toHaveBeenCalledWith(expect.stringContaining('heartbeat failed'))
})

it('reports a failed close even when the session was signalled', async ({ onTestFinished }) => {
  const { session, stderr, closed, close } = await fixture()
  onTestFinished(close)
  closed.mockRejectedValueOnce(new Error('close failed'))

  expect(await runSession(session, { signal: AbortSignal.abort() })).toBe('failed')
  expect(await session.log.events()).toContainEqual(expect.objectContaining({
    kind: 'daemon.fault_observed', operation: 'close', message: 'close failed',
  }))
  expect(stderr).toHaveBeenCalledWith(expect.stringContaining('close failed'))
})

it('records the end when a signal arrives during recap publication', async ({ onTestFinished }) => {
  const { session, close } = await fixture()
  onTestFinished(close)
  const controller = new AbortController()
  vi.spyOn(session, 'nextDecision').mockResolvedValue({ phase: 'reporting', commands: [], events: [] })
  vi.spyOn(session, 'dispatch').mockImplementation(async () => {
    controller.abort()
    await session.log.append({
      kind: 'recap.published', recap: 'night', at: session.now,
      receipt: { kind: 'local-only', localPath: absPath(session.log.path), why: 'local recap' },
      origin: { kind: 'schedule' }, causedBy: null,
    })
    return 'dispatched'
  })

  expect(await runSession(session, { signal: controller.signal, exitWhenEnded: true })).toBe('signalled')
  expect((await session.log.events()).filter(event => event.kind === 'run.ended')).toHaveLength(1)
})

it('keeps a run resumable when signalled before publication', async ({ onTestFinished }) => {
  const { session, close } = await fixture()
  onTestFinished(close)

  expect(await runSession(session, { signal: AbortSignal.abort(), exitWhenEnded: true })).toBe('signalled')
  expect((await session.log.events()).some(event => event.kind === 'run.ended')).toBe(false)
})
