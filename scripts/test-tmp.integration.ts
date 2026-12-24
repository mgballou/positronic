import { spawn, spawnSync } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { afterEach, beforeEach, expect, it } from 'vitest'

import { project } from './test-tmp-fixture.js'

let scratch = ''
beforeEach(async () => { scratch = await mkdtemp(join(tmpdir(), 'tt-integration-')) })
afterEach(async () => { await rm(scratch, { recursive: true, force: true }) })

// Opt in on Linux with pnpm exec vitest run --config scripts/vitest.test-tmp.integration.config.ts.
it.each(['normal exit', 'SIGTERM'])('keeps a live writer through %s and sweeps after it exits', async exit => {
  const pidFile = join(scratch, 'writer')
  const writer = `
    import { appendFileSync, writeFileSync } from 'node:fs'
    const [, log, report] = process.argv
    if (!log || !report) throw new Error('missing log or PID report path')
    writeFileSync(report, String(process.pid))
    const writing = setInterval(() => appendFileSync(log, '.'), 20)
    setTimeout(() => clearInterval(writing), 60_000)
  `
  const { args, report, base } = await project(scratch, `
    const { spawn } = await import('node:child_process')
    const { existsSync } = await import('node:fs')
    const log = join(tmpdir(), 'log')
    const child = spawn(process.execPath, ['--input-type=module-typescript', '-e', ${JSON.stringify(writer)}, log, ${JSON.stringify(pidFile)}], { stdio: 'ignore' })
    child.unref()
    while (!existsSync(log)) await new Promise(resolve => setTimeout(resolve, 20))
    ${exit === 'SIGTERM' ? 'await new Promise(resolve => setTimeout(resolve, 60_000))' : ''}
  `)
  const env = { ...process.env, POSITRONIC_TEST_TMP: base }
  // Own the process group so a failed assertion can still stop the worker and writer.
  const run = spawn(process.execPath, args, { env, detached: true, stdio: ['ignore', 'ignore', 'pipe'] })
  const ended = new Promise<number | null>((resolve, reject) => {
    run.once('close', resolve)
    run.once('error', reject)
  })
  let stderr = ''
  run.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk })
  const folder = join(base, `positronic-tests-${run.pid}`)
  const log = join(folder, 'log')
  const sweep = () => {
    const setup = new URL('./test-tmp.ts', import.meta.url).href
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `import setup from ${JSON.stringify(setup)}; setup()()`], {
      env, encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL',
    })
    expect(result.error).toBeUndefined()
    expect(result.status, result.stderr).toBe(0)
    return existsSync(folder)
  }

  const stopGroup = () => {
    if (run.pid === undefined) return
    try {
      process.kill(-run.pid, 'SIGKILL')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
    }
  }

  try {
    await expect.poll(() => existsSync(log), { timeout: 15_000 }).toBe(true)
    const pid = Number(await readFile(pidFile, 'utf8'))
    expect(dirname(await readFile(report, 'utf8'))).toBe(folder)
    if (exit === 'SIGTERM') run.kill('SIGTERM')
    await expect.poll(() => run.exitCode ?? run.signalCode, { timeout: 15_000 }).not.toBeNull()
    if (exit === 'normal exit') {
      expect(await ended, stderr).toBe(0)
      expect(stderr).toMatch(new RegExp(`test temp: kept .*\\b${pid}\\b`))
    }
    const size = statSync(log).size
    await expect.poll(() => statSync(log).size).toBeGreaterThan(size)
    expect(sweep()).toBe(true)
    stopGroup()
    await expect.poll(sweep, { timeout: 15_000, interval: 250 }).toBe(false)
  } finally {
    stopGroup()
    await ended
  }
}, 75_000)
