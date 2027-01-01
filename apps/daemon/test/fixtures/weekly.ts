import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WeeklyScheduleSchema } from '../../../../packages/records/src/index.js'
import type { ScheduledRow } from '../../../../packages/records/src/index.js'
import { weeklyQueueFile } from '../../../../packages/runtime/src/weekly-files.js'
import { questions, writeConfig } from '../../../cli/src/install-config.js'
import { trustCodexCwds } from '../support/codex-trust.js'
import { WeeklyController } from '../../src/weekly.js'
import type { DeviceReading } from '../../../../packages/deciding/src/device-gates.js'
import type { IntegrationAdapter } from '../../../../packages/deciding/src/integration-adapter.js'
import { instant, taskId } from '../../../../packages/deciding/src/index.js'

export const templateInput = {
  version: 1, zone: 'UTC', workTypes: ['unity', 'critic', 'arcade', 'positronic'],
  gpuProbe: ['fake-gpu'], offload: ['fake-offload'],
  runs: [
    { id: 'unity', title: 'Unity lab', days: [0], at: '09:00', until: '13:00', workTypes: ['unity', 'critic'] },
    { id: 'code', title: 'Code', days: [0], at: '13:00', until: '17:00', workTypes: ['arcade', 'positronic', 'unity'] },
  ],
}
export const healthy: DeviceReading = { memoryFreeGB: 6, diskFreeGB: 100, swapPagesPerSecond: 0, load: 1, gpuBusy: false }

/** All effects are injected; no terminal, service, GPU, real home or live agent is consulted. */
export async function simulation() {
  const root = await mkdtemp(join(tmpdir(), 'positronic-weekly-'))
  const home = join(root, 'home'), folder = join(root, 'instance'), state = join(root, 'state')
  await Promise.all([mkdir(home), mkdir(folder)])
  const answers = ['nova', folder, 'claude', 'claude,codex', 'daily@09:00-17:00']
  const config = await questions(async () => answers.shift()!, home)
  config.pools = Object.fromEntries(['claude', 'codex', 'agy'].map(pool => [pool, { concurrency: pool === 'codex' ? 6 : 8 }]))
  await writeConfig(config)
  const template = WeeklyScheduleSchema.parse(templateInput)
  let now = Date.parse('2026-11-08T09:00:00Z'), reading: DeviceReading | null = { ...healthy }
  const launched: string[] = [], messages: string[] = [], cleaned: string[] = []
  let offloads = 0, sweeps = 0, probes = 0
  const adapter: IntegrationAdapter = {
    start: async request => { launched.push(request.name!); return { runner: `pane-${request.name}` } },
    readiness: () => ({ kind: 'ready' }), usage: () => null,
  }
  const trusted = new Set<string>()
  const queue = join(root, 'queue.json'), directory = join(state, 'positronic', config.name, 'schedule', 'daily')
  await weeklyQueueFile.write(queue, { rows: [] })
  const options = { config, template, lane: 'daily', queue, directory, env: { HOME: home, XDG_STATE_HOME: state },
    dependencies: {
      now: () => now, readDevice: async () => { probes++; return reading },
      offload: async () => { offloads++ }, sweep: async () => { sweeps++ },
      cleanup: async (pane: string) => { cleaned.push(pane); return pane.includes('dirty') ? 'kept: uncommitted work' : 'closed: clean and idle' },
      notify: async (body: string) => { messages.push(body) },
      daemon: { taskAdapters: { claude: adapter, codex: adapter }, sendPrompt: async () => undefined,
        observePane: async () => ({ kind: 'open' as const, screen: 'Working on the assigned task.' }) },
    },
  }
  let controller = await WeeklyController.open(options)
  return { root, config, template, options, launched, messages, cleaned, queue,
    get controller() { return controller },
    get offloads() { return offloads }, get sweeps() { return sweeps }, get probes() { return probes },
    at: (time: string) => { now = Date.parse(`2026-11-08T${time}Z`) },
    health: (next: DeviceReading | null) => { reading = next },
    rows: async (rows: ScheduledRow[]) => {
      for (const row of rows) if (row.cwd != null) await mkdir(row.cwd, { recursive: true })
      for (const row of rows) if (row.cwd != null) trusted.add(row.cwd) // a later, smaller list must not take trust back
      await trustCodexCwds(config.roots.codex, ...trusted)
      await weeklyQueueFile.write(queue, { rows })
    },
    finish: async (id: string, verdict?: 'PASS' | 'FAIL') => {
      const session = [...controller.sessions.values()].find(session => session.state.started.includes(taskId(id)))!
      await session.log.append({ kind: 'sentinel.seen', task: taskId(id), at: instant(now), seenAt: instant(now), outcome: 'simulation completed', next: '', ...(verdict === undefined ? {} : { verdict }) })
    },
    restart: async () => { await controller.close(); controller = await WeeklyController.open(options) },
    close: async () => { await controller.close(); await rm(root, { recursive: true, force: true }) },
  }
}

export function row(root: string, id: string, workType = 'unity', pool = 'claude', gpu = false): ScheduledRow {
  return { id, workType, budget: 1, minutes: 30, lock: null, cwd: join(root, id), brief: 'Simulated work; launch no real agent.',
    gpu, agent: pool === 'codex' ? { kind: 'codex', model: 'gpt-5.5', pool } : { kind: 'claude', pool } }
}
