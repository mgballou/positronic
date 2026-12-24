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

export async function runSession(session: DaemonSession, options: RunLoopOptions = {}): Promise<RunLoopEnd> {
  return (await runWithExit(session, options)).end
}

/**
 * The daemon's poll loop: read inputs, observe tasks, decide and dispatch once a second,
 * merge beside it, and heartbeat the claims every 30 s. It closes the session before it
 * resolves.
 */
export function runWithExit(session: DaemonSession, options: RunLoopOptions = {}): Promise<RunResult> {
  return new Promise<RunResult>((resolve) => {
    let closing = false
    let pollingNow = false
    let mergeInFlight: Promise<void> | undefined

    function shutdown(end: RunLoopEnd, status: ExitCode | Promise<ExitCode> = exitCode.fault): void {
      if (closing) return
      closing = true
      clearInterval(heartbeat)
      clearInterval(polling)
      clearInterval(merging)
      options.signal?.removeEventListener('abort', onAbort)
      // The cycle in flight stops reading rows and runs no further merge; only the read or `gh` call under way (20 s at most per call) ends before the claims are released.
      session.haltMerging()
      const close = (mergeInFlight ?? Promise.resolve()).then(() => session.close())
      void Promise.allSettled([status, close]).then(([result, closed]) => {
        if (closed.status === 'rejected' || result.status === 'rejected') resolve({ end: 'failed', code: exitCode.fault })
        else resolve({ end, code: result.value })
      })
    }

    async function poll(): Promise<void> {
      if (closing || pollingNow) return
      pollingNow = true
      try {
        await session.readInputs()
        await session.observeTasks()
        const decision = await session.nextDecision()
        await session.reportBlocked()
        await session.dispatch(decision)
        if (options.exitWhenEnded === true) {
          const events = await session.log.events()
          if (currentEnd(events) >= 0) shutdown('ended', runExit(events))
        }
      } catch {
        shutdown('failed')
      } finally {
        pollingNow = false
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

    // Read at abort, before waiting for the merge or releasing the claims.
    const onAbort = () => shutdown('signalled', session.log.events().then(events => runExit(events, String(options.signal?.reason))))
    const heartbeat = setInterval(() => {
      void Promise.all([session.laneClaim.heartbeat(), session.runClaim.heartbeat()]).then((held) => {
        if (!held.every(Boolean)) shutdown('failed')
      }).catch(() => shutdown('failed'))
    }, 30_000)
    const polling = setInterval(() => void poll(), 1_000)
    const merging = setInterval(() => void mergePoll(), 1_000)
    if (options.signal?.aborted === true) onAbort()
    else options.signal?.addEventListener('abort', onAbort, { once: true })
    void poll()
  })
}
