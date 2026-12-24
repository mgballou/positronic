import { spawn } from 'node:child_process'
import type { ReleaseCheck } from '../../daemon/src/release-restart.js'
import { pinnedRuntime, readPin } from './release-pin.js'
import { checkRelease, recoverRelease } from './scheduled-release.js'

/** SIGINT or SIGTERM ends a windowed run's loop; its agents keep running in their panes. */
export function stopSignal(): AbortSignal {
  const abort = new AbortController()
  // `on`, not `once`: after a handover the service manager and the parent both signal this process,
  // and an unhandled second signal would kill it before it lets go of its claims.
  process.on('SIGINT', () => abort.abort('SIGINT'))
  process.on('SIGTERM', () => abort.abort('SIGTERM'))
  return abort.signal
}

/** Set for a process that another release started; holds what that release already knew. */
const HANDOVER = 'POSITRONIC_SCHEDULE_HANDOVER'
const NOTE_LIMIT = 800
export const stoppedEarly = 'Stopped by signal during the release check; no run started.\n'

/** `firedAt`: when the first release began this start. Its lane's window is judged by that time, however long an update takes. */
export type Carried = { readonly note?: string | undefined; readonly firedAt: number }
type Handover = Carried & { readonly runtime: string }
let supervised = false

/** Run this same command on `next`, passing on stop signals. Resolves to the release it hands over to in turn, if any. */
async function runOn(next: Handover): Promise<Handover | number> {
  const { runtime, ...carried } = next
  const child = spawn(process.execPath, [runtime, ...process.argv.slice(2)], { stdio: ['inherit', 'inherit', 'inherit', 'ipc'], env: { ...process.env, [HANDOVER]: JSON.stringify(carried) } })
  let asked: Handover | undefined, stopped = false
  const pass = (signal: NodeJS.Signals) => { stopped = true; child.kill(signal) }
  child.on('message', message => { asked = message as Handover })
  process.on('SIGINT', pass)
  process.on('SIGTERM', pass)
  try {
    const status = await new Promise<number>((resolve, reject) => {
      child.once('error', reject)
      // `close`, not `exit`: a message sent just before the exit has arrived by then.
      child.once('close', (code, signal) => {
        if (code === null) reject(new Error(`The scheduled start on ${runtime} was stopped by ${signal}`))
        else resolve(code)
      })
    })
    return stopped || status !== 0 || asked === undefined ? status : asked
  } finally {
    process.removeListener('SIGINT', pass)
    process.removeListener('SIGTERM', pass)
  }
}

/**
 * Move this scheduled start to another installed release and end as it ends. The new engine is a
 * child, not an `execve` in place: a lock names its holder by pid and start time, and an engine
 * swapped into an old process would look like a dead holder. A child that must move on again asks
 * the process above it, so a scheduler that is up for weeks is never more than two processes.
 */
export async function restartOn(runtime: string, carried: Carried): Promise<number> {
  const first: Handover = { ...carried, runtime }
  if (supervised) {
    await new Promise<void>((resolve, reject) => { process.send!(first, (error: Error | null) => error === null ? resolve() : reject(error)) })
    return 0
  }
  let next: Handover | number = first
  while (typeof next !== 'number') next = await runOn(next)
  return next
}

/** What the release that handed over left for this one. Taken once, so no agent this run starts inherits it. */
export function takeHandover(): Carried {
  const text = process.env[HANDOVER]
  delete process.env[HANDOVER]
  supervised = text !== undefined && process.send !== undefined
  return text === undefined ? { firedAt: Date.now() } : JSON.parse(text) as Carried
}

const join = (...notes: readonly (string | undefined)[]): string | undefined => notes.filter(note => note !== undefined).join(' ') || undefined

/**
 * The release this start must hand over to, if any. It comes before the config is validated: a
 * job may still start an older release, which can refuse a setting that the pinned one has added.
 */
export async function startingRelease(folder: string, carried: Carried): Promise<Carried & { readonly runtime?: string | undefined }> {
  const left = await recoverRelease(folder)
  const runtime = left.runtime ?? await pinnedRuntime(await readPin(folder))
  return { ...carried, note: join(carried.note, left.note), runtime }
}

/** A stop signal came during the release check, so the run it was for must not open. */
export class StoppedEarly extends Error {}

/** The release check for each new run of one scheduled start. A carried note belongs to the first of them. */
export function scheduledChecks(folder: string, carried: string | undefined, signal: AbortSignal, look: typeof checkRelease = checkRelease): () => Promise<ReleaseCheck> {
  let left = carried
  return async () => {
    const result = await look(folder)
    if (signal.aborted) {
      await result.release()
      throw new StoppedEarly('stopped during the release check')
    }
    const note = join(left, result.note)?.slice(0, NOTE_LIMIT)
    left = undefined
    return { ...result, ...(note === undefined ? {} : { note }) }
  }
}
