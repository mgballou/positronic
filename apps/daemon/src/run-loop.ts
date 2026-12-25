import { instant } from '../../../packages/deciding/src/primitives.js'
import { readAt } from '../../../packages/locks/src/files.js'
import { currentEnd, exitCode, runExit } from './exit-code.js'
import type { ExitCode } from './exit-code.js'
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

type RunResult = { end: RunLoopEnd; code: ExitCode }

const failed: RunResult = { end: 'failed', code: exitCode.fault }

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
  if (claim < 0 || currentEnd(events) >= 0) return
  const recap = events.slice(claim).findLast(event => event.kind === 'recap.published')
  if (recap === undefined) return
  if (!(await ownsRun(session))) throw new Error('run claim lost')
  await session.log.append({
    kind: 'run.ended', outcome: 'stopped', at: instant(Date.now()),
    origin: { kind: 'schedule' }, causedBy: recap.id,
  })
}

async function finalizeSignalledRun(session: DaemonSession, atAbort: Promise<ExitCode>): Promise<RunResult> {
  try {
    const code = await atAbort
    await endPublishedRun(session)
    return { end: 'signalled', code }
  } catch (error) {
    await reportFault(session, { operation: 'end published run', error })
    return failed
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

export async function runSession(session: DaemonSession, options: RunLoopOptions = {}): Promise<RunLoopEnd> {
  return (await runWithExit(session, options)).end
}

/**
 * The merge cycle runs beside the poll, not inside it: a slow GitHub read must
 * not hold up admission or dispatch. It throttles itself, so a one-second tick
 * only asks GitHub when a cycle is due.
 */
function mergeCycles(session: DaemonSession): { readonly poll: () => void; readonly inFlight: () => Promise<void> | undefined } {
  let current: Promise<void> | undefined
  return {
    inFlight: () => current,
    poll() {
      current ??= (async () => { await session.mergeCycle() })()
        .catch(() => { /* mergeCycle journals its own failures; one failed cycle does not end the run. */ })
        .finally(() => { current = undefined })
    },
  }
}

/**
 * The daemon's poll loop: read inputs, observe tasks, decide and dispatch once a second,
 * merge beside it, and heartbeat the claims every 30 s. It closes the session before it
 * resolves.
 */
export function runWithExit(session: DaemonSession, options: RunLoopOptions = {}): Promise<RunResult> {
  return new Promise<RunResult>((resolve) => {
    let closing = false
    let pollFault: ShutdownFault | undefined
    let pollInFlight: Promise<void> | undefined
    const merges = mergeCycles(session)

    async function shutdown(finish: () => RunResult | Promise<RunResult>, fault?: ShutdownFault): Promise<void> {
      if (closing) return
      closing = true
      for (const timer of [heartbeat, polling, merging]) clearInterval(timer)
      options.signal?.removeEventListener('abort', onAbort)
      // The cycle in flight stops reading rows and runs no further merge; only the read or `gh` call under way (20 s at most per call) ends before the claims are released.
      session.haltMerging()
      if (fault !== undefined) await reportFault(session, fault)
      await merges.inFlight()
      let result = await finish()
      try {
        await session.close()
      } catch (error) {
        await reportFault(session, {
          operation: 'close', error,
          ...(fault?.runClaimLost === true ? { runClaimLost: true } : {}),
        })
        result = failed
      }
      resolve(result)
    }

    async function finishSignal(atAbort: Promise<ExitCode>): Promise<RunResult> {
      if (options.exitWhenEnded !== true) {
        try {
          return { end: 'signalled', code: await atAbort }
        } catch (error) {
          await reportFault(session, { operation: 'read run log', error })
          return failed
        }
      }
      await pollInFlight
      if (pollFault !== undefined) {
        await reportFault(session, pollFault)
        return failed
      }
      return finalizeSignalledRun(session, atAbort)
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
        if (options.exitWhenEnded === true) {
          const events = await session.log.events()
          if (currentEnd(events) >= 0) void shutdown(() => ({ end: 'ended', code: runExit(events) }))
        }
      } catch (error) {
        pollFault = { operation: 'poll', error }
        void shutdown(() => failed, pollFault)
      }
    }

    // Read at abort, before waiting for the merge or releasing the claims.
    const onAbort = () => {
      const atAbort = session.log.events().then(events => runExit(events, String(options.signal?.reason)))
      atAbort.catch(() => { /* finishSignal reports it once the merge has stopped */ })
      void shutdown(() => finishSignal(atAbort))
    }
    const heartbeat = watchHeartbeat(session, fault => void shutdown(() => failed, fault))
    const polling = setInterval(poll, 1_000)
    const merging = setInterval(() => { if (!closing) merges.poll() }, 1_000)
    if (options.signal?.aborted === true) onAbort()
    else options.signal?.addEventListener('abort', onAbort, { once: true })
    poll()
  })
}
