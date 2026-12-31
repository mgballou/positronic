import { chmod, copyFile, mkdir, open, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { setImmediate } from 'node:timers/promises'

import { afterEach, expect, it, onTestFinished, vi } from 'vitest'

import { absPath } from '../../../packages/deciding/src/primitives.js'
import { machineLocks } from '../../../packages/locks/src/index.js'
import { LogUnavailable } from '../../../packages/store/src/errors.js'
import { FileEventLog } from '../../../packages/store/src/file-event-log.js'
import { runClaimResource } from '../src/claim.js'
import { runSession } from '../src/run-loop.js'
import { scratchDaemon } from './support/scratch-daemon.js'

vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>()
  return { ...fs, open: vi.fn(fs.open) }
})

afterEach(() => {
  vi.mocked(open).mockReset()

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
  const append = vi.spyOn(FileEventLog.prototype, 'append').mockRejectedValue(new Error('log unavailable'))

  expect(await runSession(session)).toBe('failed')
  expect(closed).toHaveBeenCalledOnce()
  expect(append).toHaveBeenCalledOnce()
  expect(stderr).toHaveBeenCalledWith(expect.stringContaining('read failed'))
})

it('refuses a missing log both in recovery and on restart', async ({ onTestFinished }) => {
  const { session, close, restart } = await fixture()
  onTestFinished(close)
  const { path } = session.log
  await rename(path, `${path}.moved`)
  const fault = { kind: 'daemon.fault_observed', at: session.now, operation: 'poll', message: 'after the move' } as const

  await expect(session.log.append(fault)).rejects.toBeInstanceOf(LogUnavailable)
  // The next append reopens the log. It must not create one, which would hold none of the run.
  await expect(session.log.append(fault)).rejects.toMatchObject({ name: 'LogUnavailable', code: 'ENOENT' })
  await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await runSession(session)).toBe('failed')
  await expect(restart()).rejects.toMatchObject({ name: 'LogUnavailable', code: 'ENOENT' })
  await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
})

it.each(['empty', 'copy', 'copy with a torn tail'])('refuses each recovery append to a %s replacement log', async (replacement) => {
  const { session, close } = await fixture()
  onTestFinished(close)
  const { path } = session.log
  const original = await readFile(path, 'utf8')
  const contents = (replacement === 'empty' ? '' : original) + (replacement === 'copy with a torn tail' ? '{' : '')
  await rename(path, `${path}.original`)
  await writeFile(path, contents)
  const fault = { kind: 'daemon.fault_observed', at: session.now, operation: 'poll', message: 'after the move' } as const

  for (let attempt = 0; attempt < 3; attempt += 1) {
    await expect(session.log.append(fault)).rejects.toThrow('another file has taken its place')
  }
  expect(await readFile(path, 'utf8')).toBe(contents)
})

it('refuses a reopen when the log disappears at the append open', async ({ onTestFinished }) => {
  const { session, close } = await fixture()
  onTestFinished(close)
  const { path } = session.log
  await rename(path, `${path}.original`)
  await copyFile(`${path}.original`, path)
  const fault = { kind: 'daemon.fault_observed', at: session.now, operation: 'poll', message: 'after the move' } as const
  await expect(session.log.append(fault)).rejects.toBeInstanceOf(LogUnavailable)

  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  vi.mocked(open).mockImplementationOnce(async (file, flags, mode) => {
    expect(file).toBe(path)
    await rename(path, `${path}.moved-during-reopen`)
    return fs.open(file, flags, mode)
  })
  await expect(session.log.append(fault)).rejects.toMatchObject({ name: 'LogUnavailable', code: 'ENOENT' })
  await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
})

it.each(['decision', 'fault journal'])('propagates an unavailable log from the %s', async (stage) => {
  const { session, close } = await fixture()
  onTestFinished(close)
  const { path } = session.log
  const original = await readFile(path, 'utf8')
  const unavailable = LogUnavailable.cannotWrite(path, 'another file has taken its place')
  const append = vi.spyOn(FileEventLog.prototype, 'append')
  if (stage === 'fault journal') await rename(path, `${path}.original`)
  // Invalidate the daemon's cached view so the decision reads the store.
  await writeFile(path, original)
  vi.spyOn(FileEventLog.prototype, 'events').mockRejectedValueOnce(stage === 'decision' ? unavailable : new Error('decision failed'))

  await expect(session.nextDecision()).rejects.toThrow('another file has taken its place')
  expect(append).toHaveBeenCalledTimes(stage === 'decision' ? 0 : 1)
  expect(await readFile(path, 'utf8')).toBe(original)
})

it('defers admission and keeps polling when a sibling run log cannot be opened', async ({ onTestFinished }) => {
  const { session, close } = await fixture()
  onTestFinished(close)
  const sibling = join(dirname(dirname(session.log.path)), 'old-run')
  await mkdir(sibling)
  const siblingLog = join(sibling, 'log.jsonl')
  await copyFile(session.log.path, siblingLog)
  await chmod(siblingLog, 0o000)

  const controller = new AbortController()
  const dispatch = session.dispatch.bind(session)
  const decisions = vi.spyOn(session, 'dispatch').mockImplementation(async (decision) => {
    const result = await dispatch(decision)
    if (decisions.mock.calls.length === 2) controller.abort()
    return result
  })

  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5_000)])
  expect(await runSession(session, { signal, exitWhenEnded: true })).toBe('signalled')
  expect(decisions.mock.calls).toEqual([
    [{ phase: 'dispatching', events: [], commands: [] }],
    [{ phase: 'dispatching', events: [], commands: [] }],
  ])
  expect(await session.log.events()).toContainEqual(expect.objectContaining({
    kind: 'daemon.fault_observed', operation: 'admission decision', code: 'EACCES',
    message: expect.stringContaining(siblingLog),
  }))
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

it('leaves a replacement writer’s log untouched after losing the run claim', async ({ onTestFinished }) => {
  const { session, stderr, close } = await fixture()
  onTestFinished(close)
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  vi.spyOn(session, 'readInputs').mockReturnValue(new Promise(() => {}))

  const end = runSession(session)
  const claim = session.runClaim
  await rename(claim.path, `${claim.path}.previous`)
  const locks = machineLocks({ instance: claim.record.instance, root: dirname(dirname(claim.path)) })
  const replacement = await locks.acquire({ kind: 'resource', resource: runClaimResource(claim.record.instance, session.run) })
  if (replacement.kind !== 'held') throw new Error('replacement could not acquire the claim')
  const writer = await FileEventLog.open(absPath(dirname(dirname(dirname(session.log.path)))), session.run)
  try {
    await writer.append({ kind: 'daemon.fault_observed', at: session.now, operation: 'poll', message: 'replacement event' })
    const before = await writer.events()
    await vi.advanceTimersByTimeAsync(30_000)

    expect(await end).toBe('failed')
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining('run claim lost'))
    expect(await replacement.lock.heartbeat()).toBe(true)
    expect(await writer.events()).toEqual(before)
  } finally {
    await writer.close()
    await replacement.lock.release()
  }
})

it.each(['poll', 'heartbeat', 'end published run', 'close'])(
  'keeps the %s fault on stderr when ownership cannot be confirmed',
  async (operation) => {
    const { session, stderr, closed, close } = await fixture()
    onTestFinished(close)
    await rename(session.runClaim.path, `${session.runClaim.path}.previous`)
    const before = await session.log.events()
    const error = new Error('test fault')
    if (operation === 'poll') vi.spyOn(session, 'readInputs').mockRejectedValue(error)
    if (operation === 'end published run') vi.spyOn(session.log, 'events').mockRejectedValueOnce(error)
    if (operation === 'close') closed.mockRejectedValueOnce(error)

    if (operation === 'heartbeat') {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
      vi.spyOn(session, 'readInputs').mockReturnValue(new Promise(() => {}))
      vi.spyOn(session.runClaim, 'heartbeat').mockRejectedValue(error)
      const end = runSession(session)
      await vi.advanceTimersByTimeAsync(30_000)
      expect(await end).toBe('failed')
    } else {
      expect(await runSession(session, {
        ...(operation === 'poll' ? {} : { signal: AbortSignal.abort(), exitWhenEnded: true }),
      })).toBe('failed')
    }
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining(`Daemon ${operation} failed: test fault`))
    expect(await session.log.events()).toEqual(before)
  },
)

it('can record lane loss when the run claim is still held', async ({ onTestFinished }) => {
  const { session, stderr, close } = await fixture()
  onTestFinished(close)
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  vi.spyOn(session, 'readInputs').mockReturnValue(new Promise(() => {}))
  vi.spyOn(session.laneClaim, 'heartbeat').mockResolvedValue(false)

  const end = runSession(session)
  await vi.advanceTimersByTimeAsync(30_000)
  expect(await end).toBe('failed')
  expect(stderr).toHaveBeenCalledWith(expect.stringContaining('lane claim lost'))
  expect(await session.log.events()).toContainEqual(expect.objectContaining({
    kind: 'daemon.fault_observed', operation: 'heartbeat', message: 'lane claim lost',
  }))
})

it('makes one fault write attempt and releases the claim while the disk is still full', async ({ onTestFinished }) => {
  const { session, stderr, closed, close } = await fixture()
  onTestFinished(close)
  vi.spyOn(session, 'readInputs').mockRejectedValue(new Error('input failed'))
  const append = vi.spyOn(FileEventLog.prototype, 'append').mockRejectedValue(
    LogUnavailable.cannotWrite(session.log.path, 'disk full', 'ENOSPC'),
  )

  const end = runSession(session)
  try {
    await vi.waitFor(() => expect(closed).toHaveBeenCalledOnce(), { timeout: 300 })
    expect(await end).toBe('failed')
    expect(await session.runClaim.heartbeat()).toBe(false)
    expect(append).toHaveBeenCalledOnce()
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining('input failed'))
  } finally {
    append.mockRestore()
    await end
  }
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

it('does not end a published run after losing its claim', async ({ onTestFinished }) => {
  const { session, stderr, close } = await fixture()
  onTestFinished(close)
  await session.log.append({
    kind: 'recap.published', recap: 'night', at: session.now,
    receipt: { kind: 'local-only', localPath: absPath(session.log.path), why: 'local recap' },
    origin: { kind: 'schedule' }, causedBy: null,
  })
  const before = await session.log.events()
  await rename(session.runClaim.path, `${session.runClaim.path}.previous`)

  expect(await runSession(session, { signal: AbortSignal.abort(), exitWhenEnded: true })).toBe('failed')
  expect(stderr).toHaveBeenCalledWith(expect.stringContaining('run claim lost'))
  expect(await session.log.events()).toEqual(before)
})

it('keeps a run resumable when signalled before publication', async ({ onTestFinished }) => {
  const { session, close } = await fixture()
  onTestFinished(close)

  expect(await runSession(session, { signal: AbortSignal.abort(), exitWhenEnded: true })).toBe('signalled')
  expect((await session.log.events()).some(event => event.kind === 'run.ended')).toBe(false)
})

async function publishRecap(session: Awaited<ReturnType<typeof fixture>>['session']): Promise<void> {
  await session.log.append({
    kind: 'recap.published', recap: 'night', at: session.now,
    receipt: { kind: 'local-only', localPath: absPath(session.log.path), why: 'local recap' },
    origin: { kind: 'schedule' }, causedBy: null,
  })
}

it.each(['poll', 'end published run'])('keeps a sync failure in %s off the uncertain writer', async (operation) => {
  const { session, stderr, close } = await fixture()
  onTestFinished(close)
  if (operation === 'end published run') await publishRecap(session)
  const before = await session.log.events()
  const probe = await open(session.log.path, 'r')
  const prototype = Object.getPrototypeOf(probe) as Pick<typeof probe, 'sync'>
  await probe.close()
  vi.spyOn(prototype, 'sync').mockRejectedValueOnce(Object.assign(new Error('sync failed'), { code: 'EIO' }))
  vi.spyOn(session, 'readInputs').mockImplementation(async () => {
    await session.log.append({ kind: 'run.grounded', at: session.now, origin: { kind: 'schedule' }, causedBy: null })
    return { state: session.state, applied: 0, refused: 0 }
  })

  expect(await runSession(session, {
    exitWhenEnded: true,
    ...(operation === 'end published run' ? { signal: AbortSignal.abort() } : {}),
  })).toBe('failed')
  const events = await session.log.events()
  expect(new Set(events.map(event => event.id)).size).toBe(events.length)
  expect(events.slice(before.length).map(event => event.kind)).toEqual([
    operation === 'poll' ? 'run.grounded' : 'run.ended',
  ])
  expect(stderr).toHaveBeenCalledWith(expect.stringContaining(`Daemon ${operation} failed:`))
  expect(stderr).toHaveBeenCalledWith(expect.stringContaining('sync failed'))
})

it.each(['readInputs', 'observeTasks', 'nextDecision', 'reportBlocked', 'dispatch', 'end check'] as const)(
  'preserves a %s rejection during scheduled signal shutdown',
  async (stage) => {
    const { session, stderr, close } = await fixture()
    onTestFinished(close)
    vi.spyOn(session, 'readInputs').mockResolvedValue({ state: session.state, applied: 0, refused: 0 })
    vi.spyOn(session, 'observeTasks').mockResolvedValue(undefined)
    vi.spyOn(session, 'nextDecision').mockResolvedValue({ phase: 'reporting', commands: [], events: [] })
    vi.spyOn(session, 'reportBlocked').mockResolvedValue(undefined)
    const before = await session.log.events()
    const controller = new AbortController()
    const reject = async (): Promise<never> => {
      controller.abort()
      await setImmediate()
      throw new Error('poll step failed')
    }
    if (stage === 'end check') {
      vi.spyOn(session, 'dispatch').mockImplementation(async () => {
        await publishRecap(session)
        vi.spyOn(session.log, 'events').mockImplementationOnce(reject)
        return 'dispatched'
      })
    } else if (stage === 'dispatch') {
      vi.spyOn(session, 'dispatch').mockImplementation(async () => {
        await publishRecap(session)
        return reject()
      })
    } else {
      vi.spyOn(session, stage).mockImplementation(reject)
    }

    expect(await runSession(session, { signal: controller.signal, exitWhenEnded: true })).toBe('failed')
    expect(stderr).toHaveBeenCalledWith('Daemon poll failed: poll step failed\n')
    const events = (await session.log.events()).slice(before.length)
    expect(events.filter(event => event.kind === 'daemon.fault_observed')).toEqual([
      expect.objectContaining({ operation: 'poll', message: 'poll step failed' }),
    ])
    expect(events.some(event => event.kind === 'run.ended')).toBe(false)
  },
)
