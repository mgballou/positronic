import { instant } from '../../../packages/deciding/src/primitives.js'
import { readAt } from '../../../packages/locks/src/files.js'
import type { DaemonSession } from './main.js'

export type RunLoopOptions = {
  /**
   * Stop once the run log ends in `run.ended`. A scheduled fire sets it, so the process
   * exits when its run is over and the lane is free for the next window. The development
   * daemon leaves it unset and keeps polling until it is signalled.
   */
  readonly exitWhenEnded?: boolean
  readonly signal?: AbortSignal
}

export type RunLoopEnd = 'ended' | 'signalled' | 'failed'

async function runHasEnded(session: DaemonSession): Promise<boolean> {
  const events = await session.log.events()
  return events.findLastIndex((event) => event.kind === 'run.ended') > events.findLastIndex((event) => event.kind === 'run.claimed')
}

type ShutdownFault = { operation: string; error: unknown; runClaimLost?: boolean }

async function ownsRun(session: DaemonSession): Promise<boolean> {
  const claim = session.runClaim
  return (await readAt(claim.path))?.record.token === claim.token
}

async function reportFault(session: DaemonSession, { operation, error, runClaimLost }: ShutdownFault): Promise<void> {
  const message = error instanceof Error ? error.message : String(error)
  try {
    process.stderr.write(`Daemon ${operation} failed: ${message}\n`)
  } catch { /* a broken stderr must not prevent the log write */ }
  if (runClaimLost === true) return
  try {
    await session.log.appendFault(
      { at: instant(Date.now()), kind: 'daemon.fault_observed', operation, message },
      () => ownsRun(session),
    )
  } catch { /* an unreadable claim leaves only stderr */ }
}

// A signal to a scheduled run can interrupt the wait for the agent's answer after local publication.
// Leave earlier interruptions open for a subsequent daemon to resume.
async function endPublishedRun(session: DaemonSession): Promise<void> {
  const events = await session.log.events()
  const claim = events.findLastIndex(event => event.kind === 'run.claimed')
  if (claim < 0 || events.findLastIndex(event => event.kind === 'run.ended') > claim) return
  const recap = events.slice(claim).findLast(event => event.kind === 'recap.published')
  if (recap === undefined) return
  if (!(await ownsRun(session))) throw new Error('run claim lost')
  await session.log.append({
    kind: 'run.ended', outcome: 'stopped', at: instant(Date.now()),
    origin: { kind: 'schedule' }, causedBy: recap.id,
  })
}

async function finalizeSignalledRun(session: DaemonSession): Promise<RunLoopEnd> {
  try {
    await endPublishedRun(session)
    return 'signalled'
  } catch (error) {
    await reportFault(session, { operation: 'end published run', error })
    return 'failed'
  }
}

function watchHeartbeat(session: DaemonSession, onFault: (fault: ShutdownFault) => void): NodeJS.Timeout {
  return setInterval(() => {
    void Promise.allSettled([session.laneClaim.heartbeat(), session.runClaim.heartbeat()]).then(([lane, run]) => {
      if (run.status === 'fulfilled' && !run.value) {
        onFault({ operation: 'heartbeat', error: 'run claim lost', runClaimLost: true })
      } else if (run.status === 'rejected') {
        onFault({ operation: 'heartbeat', error: run.reason })
      } else if (lane.status === 'rejected') {
        onFault({ operation: 'heartbeat', error: lane.reason })
      } else if (!lane.value) {
        onFault({ operation: 'heartbeat', error: 'lane claim lost' })
      }
    })
  }, 30_000)
}

/**
 * The daemon's poll loop: read inputs, observe tasks, decide and dispatch once a second,
 * merge beside it, and heartbeat the claims every 30 s. It closes the session before it
 * resolves.
 */
export function runSession(session: DaemonSession, options: RunLoopOptions = {}): Promise<RunLoopEnd> {
  return new Promise<RunLoopEnd>((resolve) => {
    let closing = false
    let pollFault: ShutdownFault | undefined
    let pollInFlight: Promise<void> | undefined
    let mergeInFlight: Promise<void> | undefined

    async function shutdown(end: RunLoopEnd, fault?: ShutdownFault): Promise<void> {
      if (closing) return
      closing = true
      clearInterval(heartbeat)
      clearInterval(polling)
      clearInterval(merging)
      options.signal?.removeEventListener('abort', onAbort)
      // The cycle in flight stops reading rows and runs no further merge; only the read or `gh` call under way (20 s at most per call) ends before the claims are released.
      session.haltMerging()
      if (fault !== undefined) await reportFault(session, fault)
      await mergeInFlight
      if (end === 'signalled' && options.exitWhenEnded === true) end = await finishSignal()
      try {
        await session.close()
      } catch (error) {
        await reportFault(session, {
          operation: 'close', error,
          ...(fault?.runClaimLost === true ? { runClaimLost: true } : {}),
        })
        end = 'failed'
      }
      resolve(end)
    }

    async function finishSignal(): Promise<RunLoopEnd> {
      await pollInFlight
      if (pollFault !== undefined) {
        await reportFault(session, pollFault)
        return 'failed'
      }
      return finalizeSignalledRun(session)
    }

    function poll(): void {
      if (closing || pollInFlight !== undefined) return
      pollInFlight = tick().finally(() => { pollInFlight = undefined })
    }

    async function tick(): Promise<void> {
      try {
        await session.readInputs()
        if (closing) return
        await session.observeTasks()
        if (closing) return
        const decision = await session.nextDecision()
        if (closing) return
        await session.reportBlocked()
        if (closing) return
        await session.dispatch(decision)
        if (options.exitWhenEnded === true && await runHasEnded(session)) void shutdown('ended')
      } catch (error) {
        pollFault = { operation: 'poll', error }
        void shutdown('failed', pollFault)
      }
    }

    /**
     * The merge cycle runs beside the poll, not inside it: a slow GitHub read must
     * not hold up admission or dispatch. It throttles itself, so a one-second tick
     * only asks GitHub when a cycle is due.
     */
    async function mergePoll(): Promise<void> {
      if (closing || mergeInFlight !== undefined) return
      mergeInFlight = (async () => {
        try {
          await session.mergeCycle()
        } catch {
          // mergeCycle journals its own failures; one failed cycle does not end the run.
        } finally {
          mergeInFlight = undefined
        }
      })()
      await mergeInFlight
    }

    const onAbort = () => void shutdown('signalled')
    const heartbeat = watchHeartbeat(session, fault => void shutdown('failed', fault))
    const polling = setInterval(poll, 1_000)
    const merging = setInterval(() => void mergePoll(), 1_000)
    if (options.signal?.aborted === true) onAbort()
    else options.signal?.addEventListener('abort', onAbort, { once: true })
    poll()
  })
}
