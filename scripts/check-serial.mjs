// @ts-check
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

/** @typedef {{ pid: number, token: string }} LockOwner */

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const lockDirectory = process.env['POSITRONIC_CHECK_LOCK_DIRECTORY'] ?? join(tmpdir(), 'positronic-full-check.lock')

/** @param {number} pid */
function isProcessAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return /** @type {NodeJS.ErrnoException} */ (error).code === 'EPERM'
  }
}

/** @param {string} directory */
async function readOwner(directory) {
  try {
    /** @type {unknown} */
    const value = JSON.parse(await readFile(join(directory, 'owner.json'), 'utf8'))
    if (typeof value !== 'object' || value === null) return undefined
    const owner = /** @type {Partial<LockOwner>} */ (value)
    return Number.isInteger(owner.pid) && typeof owner.token === 'string' ? /** @type {LockOwner} */ (owner) : undefined
  } catch {
    return undefined
  }
}

/** @param {string} directory @param {LockOwner} observedOwner */
async function removeStaleLock(directory, observedOwner) {
  const claimedDirectory = `${directory}.stale-${process.pid}-${randomUUID()}`
  try {
    await rename(directory, claimedDirectory)
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') return
    throw error
  }

  const claimedOwner = await readOwner(claimedDirectory)
  if (claimedOwner?.token !== observedOwner.token || isProcessAlive(claimedOwner.pid)) {
    try {
      await rename(claimedDirectory, directory)
    } catch {
      // A later owner may already have recreated the lock directory.
    }
    return
  }
  await rm(claimedDirectory, { recursive: true, force: true })
}

/** Acquire the process-wide check lock and return its release function. */
async function acquireLock() {
  const owner = { pid: process.pid, token: randomUUID() }
  let announcedWaiting = false

  while (true) {
    try {
      await mkdir(lockDirectory)
      await writeFile(join(lockDirectory, 'owner.json'), JSON.stringify(owner), { flag: 'wx' })
      return async () => {
        const currentOwner = await readOwner(lockDirectory)
        if (currentOwner?.token === owner.token) await rm(lockDirectory, { recursive: true, force: true })
      }
    } catch (error) {
      const code = /** @type {NodeJS.ErrnoException} */ (error).code
      if (code !== 'EEXIST') {
        await rm(lockDirectory, { recursive: true, force: true })
        throw error
      }

      const currentOwner = await readOwner(lockDirectory)
      if (currentOwner && !isProcessAlive(currentOwner.pid)) {
        await removeStaleLock(lockDirectory, currentOwner)
        continue
      }
      if (!announcedWaiting) {
        process.stderr.write('check-serial: another full check is running; waiting\n')
        announcedWaiting = true
      }
      await delay(100)
    }
  }
}

/** @param {string[]} command */
function runCommand(command) {
  const [program, ...args] = command
  if (!program) throw new Error('Usage: check-serial.mjs <command> [args...]')
  return new Promise((resolvePromise, reject) => {
    const child = spawn(program, args, { cwd: root, stdio: 'inherit' })
    /** @param {NodeJS.Signals} signal */
    const forwardInterrupt = (signal) => child.kill(signal)
    const onInterrupt = () => forwardInterrupt('SIGINT')
    const onTerminate = () => forwardInterrupt('SIGTERM')
    process.once('SIGINT', onInterrupt)
    process.once('SIGTERM', onTerminate)
    child.once('error', reject)
    child.once('exit', (code, signal) => {
      process.off('SIGINT', onInterrupt)
      process.off('SIGTERM', onTerminate)
      if (signal) process.exitCode = 1
      resolvePromise(code ?? 1)
    })
  })
}

const releaseLock = await acquireLock()
try {
  const command = process.argv.slice(2)
  const exitCode = await runCommand(command.length > 0 ? command : ['pnpm', 'run', 'check:tasks'])
  process.exitCode = exitCode
} finally {
  await releaseLock()
}
