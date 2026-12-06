import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { expect, test } from 'vitest'

const delay = promisify(setTimeout)

function waitForChild(child: ReturnType<typeof spawn>, name: string) {
  return new Promise<void>((resolvePromise, reject) => {
    child.once('error', reject)
    child.once('exit', (code) => code === 0 ? resolvePromise() : reject(new Error(`${name} exited ${code}`)))
  })
}

test('a second check waits until the first check releases the machine lock', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'positronic-check-serial-'))
  const lock = join(directory, 'check.lock')
  const firstStarted = join(directory, 'first-started')
  const secondStarted = join(directory, 'second-started')
  const script = resolve('scripts/check-serial.mjs')
  const childEnv = { ...process.env, POSITRONIC_CHECK_LOCK_DIRECTORY: lock }
  const first = spawn(process.execPath, [
    script,
    process.execPath,
    '-e',
    `require('node:fs').writeFileSync(${JSON.stringify(firstStarted)}, 'started'); setTimeout(() => {}, 2000)`,
  ], { env: childEnv, stdio: 'ignore' })

  try {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      try {
        await readFile(firstStarted)
        break
      } catch {
        if (first.exitCode !== null) throw new Error('First check exited before it started')
        await delay(20)
      }
    }

    const second = spawn(process.execPath, [
      script,
      process.execPath,
      '-e',
      `require('node:fs').writeFileSync(${JSON.stringify(secondStarted)}, 'started')`,
    ], { env: childEnv, stdio: ['ignore', 'ignore', 'pipe'] })

    try {
      let waitingOutput = ''
      await new Promise<void>((resolvePromise, reject) => {
        const timeout = setTimeout(() => reject(new Error('Second check did not report waiting for the lock')), 5000)
        second.stderr.on('data', (chunk: Buffer) => {
          waitingOutput += chunk.toString()
          if (waitingOutput.includes('another full check is running; waiting')) {
            clearTimeout(timeout)
            resolvePromise()
          }
        })
      })
      await expect(readFile(secondStarted)).rejects.toMatchObject({ code: 'ENOENT' })
      await Promise.all([waitForChild(first, 'First check'), waitForChild(second, 'Second check')])
      await expect(readFile(secondStarted, 'utf8')).resolves.toBe('started')
    } finally {
      if (second.exitCode === null) second.kill('SIGTERM')
    }
  } finally {
    if (first.exitCode === null) first.kill('SIGTERM')
    await rm(directory, { recursive: true, force: true })
  }
}, 10_000)
