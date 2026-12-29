import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { expect, it } from 'vitest'

import type { Event } from '../../../packages/deciding/src/index.js'
import { validateConfig } from '../../cli/src/config-validation.js'
import { readConfig, writeConfig } from '../../cli/src/install-config.js'
import type { InstallConfig } from '../../cli/src/install-config.js'
import { dropNameOf } from '../src/usage-meter.js'
import { limitDaemon } from './fixtures/limit-daemon.js'

const run = 'prepaid-model-switch'
const daemon = fileURLToPath(new URL('../src/bin.ts', import.meta.url))
const cli = fileURLToPath(new URL('../../cli/src/bin.ts', import.meta.url))

function startDaemon(folder: string, env: NodeJS.ProcessEnv) {
  const until = new Date(Date.now() + 3 * 3_600_000).toTimeString().slice(0, 5)
  const child = spawn(process.execPath, [
    '--import', 'tsx', daemon, '--config', folder, '--lane', 'night', '--run', run, '--until', until,
  ], { env, stdio: ['ignore', 'ignore', 'pipe'] })
  let stderr = ''
  child.stderr?.setEncoding('utf8').on('data', (text: string) => { stderr += text })
  const exited = once(child, 'close')
  return {
    check() {
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`Daemon exited ${child.exitCode ?? child.signalCode}: ${stderr}`)
      }
    },
    async stop() {
      const stopped = once(child, 'exit', { signal: AbortSignal.timeout(8_000) })
      child.kill('SIGTERM')
      await stopped
      await exited
      expect(child.exitCode, stderr).toBe(3)
    },
    async close() {
      child.kill('SIGKILL')
      await exited
    },
  }
}

type Measurement = Extract<Event, { kind: 'cost.measured' }>
const atCeiling = (event: Event) => event.kind === 'task.stuck' && event.evidence === 'prepaid-row-ceiling'

async function eventsAt(log: string): Promise<Event[]> {
  const text = await readFile(log, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return ''
  })
  return text.split('\n').slice(0, -1).map(line => JSON.parse(line) as Event)
}

async function finishRun(root: string, control: string) {
  const sentinels = join(root, 'sentinels')
  await mkdir(sentinels, { recursive: true })
  await writeFile(join(sentinels, 'row.json'), JSON.stringify({
    task: 'row', finished_at: new Date().toISOString(), elapsed_minutes: 1,
    status: 'done', outcome: 'Finished the sample work.', next: null, produced: [],
    checks: [{ kind: 'self-check', name: 'inspect the sample edit', result: 'passed', evidence: 'Read the sample file.' }],
  }))
  await writeFile(join(control, '002-stop.json'), JSON.stringify({
    kind: 'control', verb: 'stop', runId: run, origin: { kind: 'human', via: 'cli' },
  }))
}

it('records the prepaid backstop once at a lower bound across a daemon restart and prints it in recap', async () => {
  const now = Date.now()
  const fx = await limitDaemon(run, {
    at: new Date(now).toISOString(), kind: 'claude', panePrefix: 'stub:',
    pools: { claude: { concurrency: 1, budget: { shape: 'seat' } } },
  })
  let worker: ReturnType<typeof startDaemon> | undefined
  const root = join(fx.state, 'positronic', 'nova')
  const log = join(root, 'runs', run, 'log.jsonl')
  const runCli = async (command: string, ...args: string[]) => (await promisify(execFile)(process.execPath, [
    '--import', 'tsx', cli, command, '--folder', fx.folder, ...args,
  ], { env: fx.env, timeout: 15_000 })).stdout
  async function until<T>(find: (events: Event[]) => T | undefined) {
    await expect.poll(async () => { worker?.check(); return find(await eventsAt(log)) }, { timeout: 15_000 }).toBeDefined()
    return find(await eventsAt(log))!
  }
  try {
    const config = await readConfig(fx.folder)
    const period = { startsAt: now - 60_000, endsAt: now + 86_400_000 }
    const next: InstallConfig = { ...config, integrations: [{
      name: 'claude', harness: 'claude', modelFamilies: [], budget: {
        billingKind: 'prepaid', amount: 100, unit: 'USD', period,
        resetRule: { previousResetAt: period.startsAt, nextResetAt: period.endsAt },
        maxReadingAgeMs: 86_400_000, readings: [{ at: now, amount: 0, unit: 'USD', source: 'measured' }],
      },
    }] }
    validateConfig(next)
    await writeConfig(next)
    await fx.add('row', { budget: 5, minutes: 30 })
    worker = startDaemon(fx.folder, fx.env)
    const started = await until(events => events.find(e => e.kind === 'task.started'))
    expect(started.task).toBe('row')
    const dropName = dropNameOf(started.pane)
    if (dropName === null) throw new Error('Stub pane cannot write a status drop')
    const drops = join(fx.home, '.claude', 'statusline')
    await mkdir(drops, { recursive: true })
    const report = async (cost: number, switched: boolean, sessionTotal?: number) => {
      const tmp = join(drops, 'next.json.tmp')
      await writeFile(tmp, JSON.stringify({
        session_id: 'fixture-session',
        modelUsage: { alpha: { costUSD: cost }, ...(switched ? { beta: { inputTokens: 10 } } : {}) },
        ...(sessionTotal === undefined ? {} : { cost: { total_cost_usd: sessionTotal } }),
      }))
      await rename(tmp, join(drops, dropName))
      return until(events => events.find((e): e is Measurement =>
        e.kind === 'cost.measured' && e.spend.models?.some(model => model.model === 'alpha' && model.dollars === cost) === true,
      ))
    }

    await report(3, false, 3)
    await report(4, true)
    await worker.stop()
    expect((await eventsAt(log)).filter(atCeiling)).toHaveLength(0)
    worker = startDaemon(fx.folder, fx.env)
    // The new daemon has only the run log to tell it that beta is still missing a cost.
    const crossing = await report(6.009, false)
    expect(crossing.spend).toMatchObject({ dollars: 6.009, lowerBound: true })
    const backstop = await until(events => events.find(atCeiling))
    const events = await eventsAt(log)
    expect(events.findIndex(e => e.id === crossing.id)).toBeLessThan(events.findIndex(e => e.id === backstop.id))

    await worker.stop()
    const readsBeforeRestart = (await fx.world()).paneReads
    await writeFile(join(fx.folder, 'work.txt'), 'The stub row made another edit.')
    worker = startDaemon(fx.folder, fx.env)
    // A real edit can restart ordinary stalled-row supervision. It cannot reopen this backstop.
    await expect.poll(async () => (await fx.world()).paneReads, { timeout: 15_000 }).toBeGreaterThanOrEqual(readsBeforeRestart + 3)
    await finishRun(root, fx.control)
    await until(events => events.find(e => e.kind === 'recap.published'))
    expect((await eventsAt(log)).filter(atCeiling)).toHaveLength(1)
    expect(await runCli('recap', run)).toContain('at least $6.00')
    const [usage, budgets] = await Promise.all([runCli('usage', '--json'), runCli('budgets')])
    expect(JSON.parse(usage)).toMatchObject({ pools: [{ pool: 'claude', used: null }] })
    expect(budgets).toContain('$0.00 of $100.00')
  } finally {
    await worker?.close()
    await fx.close()
  }
}, 90_000)
