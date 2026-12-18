import { spawn } from 'node:child_process'
import type { ReleaseCheck } from '../../daemon/src/release-restart.js'
import { checkRelease } from './scheduled-release.js'

/** SIGINT or SIGTERM ends a windowed run's loop; its agents keep running in their panes. */
export function stopSignal(): AbortSignal {
  const abort = new AbortController()
  // `on`, not `once`: after a handover the service manager and the parent both signal this process,
  // and an unhandled second signal would kill it before it lets go of its claims.
  process.on('SIGINT', () => abort.abort())
  process.on('SIGTERM', () => abort.abort())
  return abort.signal
}

/** Carries the release check's note across a handover, so the run that starts there can log it. */
const NOTE = 'POSITRONIC_SCHEDULE_RELEASE_NOTE'
/** Says that the process above can start the next release, so handovers never stack up. */
const SUPERVISED = 'POSITRONIC_SCHEDULE_SUPERVISED'
const NOTE_LIMIT = 800
export const stoppedEarly = 'Stopped by signal during the release check; no run started.\n'

type Handover = { readonly runtime: string; readonly note?: string | undefined }
let supervised = false

/** Run this same command on `next`, passing on stop signals. Resolves to the release it hands over to in turn, if any. */
async function runOn(next: Handover): Promise<Handover | undefined> {
  const env = { ...process.env, [SUPERVISED]: '1', ...(next.note === undefined ? {} : { [NOTE]: next.note }) }
  const child = spawn(process.execPath, [next.runtime, ...process.argv.slice(2)], { stdio: ['inherit', 'inherit', 'inherit', 'ipc'], env })
  let asked: Handover | undefined, stopped = false
  const pass = (signal: NodeJS.Signals) => { stopped = true; child.kill(signal) }
  child.on('message', message => { asked = message as Handover })
  process.on('SIGINT', pass)
  process.on('SIGTERM', pass)
  try {
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject)
      // `close`, not `exit`: a message sent just before the exit has arrived by then.
      child.once('close', (code, signal) => code === 0 ? resolve() : reject(new Error(`The scheduled start on ${next.runtime} ${signal ? `was stopped by ${signal}` : `exited ${code}`}`)))
    })
  } finally {
    process.removeListener('SIGINT', pass)
    process.removeListener('SIGTERM', pass)
  }
  return stopped ? undefined : asked
}

/**
 * Move this scheduled start to another installed release and end as it ends. The new engine is a
 * child, not an `execve` in place: a lock names its holder by pid and start time, and an engine
 * swapped into an old process would look like a dead holder. A child that must move on again asks
 * the process above it, so a scheduler that is up for weeks is never more than two processes.
 */
export async function restartOn(runtime: string, note?: string): Promise<string> {
  if (supervised) {
    await new Promise<void>((resolve, reject) => { process.send!({ runtime, note }, (error: Error | null) => error === null ? resolve() : reject(error)) })
    return ''
  }
  for (let next: Handover | undefined = { runtime, note }; next !== undefined;) next = await runOn(next)
  return ''
}

/** The note the release that handed over left for this one. Taken once, so no agent this run starts inherits it. */
export function takeNote(): string | undefined {
  const note = process.env[NOTE]
  supervised = process.env[SUPERVISED] === '1' && process.send !== undefined
  delete process.env[NOTE]
  delete process.env[SUPERVISED]
  return note
}

/** The release check for each new run of one scheduled start. A carried note belongs to the first of them. */
export function scheduledChecks(folder: string, carried: string | undefined): () => Promise<ReleaseCheck> {
  let left = carried
  return async () => {
    const result = await checkRelease(folder)
    const note = (result.note ?? left)?.slice(0, NOTE_LIMIT)
    left = undefined
    return { ...result, ...(note === undefined ? {} : { note }) }
  }
}
