import { spawn } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { expect, it } from 'vitest'

import type { EventDraft, RunState } from '../../../packages/deciding/src/index.js'
import { EMPTY_RUN_STATE, queueView } from '../../../packages/deciding/src/event.js'
import { absPath, costPerPoint, dollars, duration, instant, mins, percent, runId, taskId, zone } from '../../../packages/deciding/src/index.js'
import { codexAdapter } from '../../../packages/deciding/src/adapters/codex.js'
import { FileEventLog } from '../../../packages/store/src/file-event-log.js'
import { questions, writeConfig } from '../../cli/src/install-config.js'
import { seedFor } from '../src/continuation.js'
import { startAndObserveTask } from '../src/supervise.js'

const task = {
  id: taskId('vanished-pane-task'),
  budget: dollars(5),
  minutes: duration(20),
  lock: null,
  brief: 'Do the selected work.',
  cwd: absPath('/tmp/task-workspace'),
  agent: { kind: 'codex' as const },
}

const empty: RunState = EMPTY_RUN_STATE({
  zone: zone('America/New_York'), rate: costPerPoint(0.39), ceiling: percent(85), deadline: null,
  concurrency: 1, idleSpan: mins(20), refill: false, recapWait: mins(10),
})

const adapter = codexAdapter({
  configRoot: '/tmp/codex-config',
  launch: async () => { throw new Error('herdr: pane_not_found: work:pane-2') },
})

const start = async (state: RunState) => {
  const events: EventDraft[] = []
  await startAndObserveTask({
    task, state, chosen: { kind: 'codex' }, adapter, now: instant(1_800_000_000_000),
    append: async (event) => { events.push(event) },
    sendPrompt: async () => undefined,
    observePane: async () => ({ kind: 'closed' }),
  })
  return events
}

it('keeps the row after the first pane_not_found start', async () => {
  const events = await start(empty)
  expect(events).toHaveLength(2)
  expect(events[0]).toMatchObject({ kind: 'task.starting', task: task.id, attempt: 1 })
  expect(events[1]).toMatchObject({
    kind: 'fault.raised',
    fault: { kind: 'agent-start-refused', task: task.id },
  })
})

it('abandons the row after the second consecutive pane_not_found start', async () => {
  const fault = { kind: 'agent-start-refused' as const, agent: 'codex', task: task.id, attempts: 0, detail: 'pane_not_found' }
  const retrying: RunState = {
    ...empty,
    fault: { fault, since: instant(1_799_999_995_000), attempts: [{ at: instant(1_799_999_999_000), what: 'start', result: 'pane_not_found' }] },
  }
  const events = await start(retrying)
  expect(events.map((event) => event.kind)).toEqual(['task.starting', 'task.abandoned', 'fault.cleared'])
  expect(events[1]).toMatchObject({ kind: 'task.abandoned', task: task.id, why: 'pane-closed' })
  expect(queueView({
    ...retrying,
    queue: [task],
    running: [],
    abandoned: [{ task: task.id, why: 'pane-closed', at: instant(1_800_000_000_000) }],
  })).toMatchObject([{ kind: 'resolved', task }])
})

type DaemonFixture = {
  readonly scratch: string
  readonly state: string
  readonly config: Awaited<ReturnType<typeof questions>>
  readonly run: string
  readonly taskName: string
  readonly eventLog: string
  readonly herdrLog: string
  readonly child: ReturnType<typeof spawn>
}

async function makeDaemonFixture(): Promise<DaemonFixture> {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-daemon-vanished-pane-'))
  const home = join(scratch, 'home')
  const state = join(scratch, 'state')
  const folder = join(scratch, 'instance')
  const taskFolder = join(scratch, 'task')
  const bin = join(scratch, 'bin')
  const control = join(state, 'positronic', 'nova', 'control')
  const run = 'vanished-pane-run'
  const eventLog = join(state, 'positronic', 'nova', 'runs', run, 'log.jsonl')
  const herdrLog = join(scratch, 'herdr-starts.log')
  const taskName = 'vanished-pane-task'
  const script = join(bin, 'herdr')
  await Promise.all([
    mkdir(home, { recursive: true }),
    mkdir(folder, { recursive: true }),
    mkdir(taskFolder, { recursive: true }),
    mkdir(bin, { recursive: true }),
    mkdir(control, { recursive: true }),
  ])
  const answers = ['nova', folder, 'codex', '', '']
  const config = await questions(async () => answers.shift()!, home)
  config.lanes.push({ name: 'night', at: '23:00', until: '08:00', on: true })
  await writeConfig(config)
  await writeFile(join(control, '001-add.json'), JSON.stringify({
    kind: 'add',
    runId: run,
    task: {
      id: taskName, budget: 1, minutes: 5, lock: null, cwd: taskFolder,
      brief: 'Run the task through the daemon entry point.',
    },
    origin: { kind: 'human', via: 'cli' },
  }))
  await writeFile(script, [
    '#!/bin/sh',
    'case "$*" in',
    '  *"workspace create"*) printf \'%s\\n\' \'{"result":{"root_pane":{"pane_id":"work:pane-1"},"workspace":{"workspace_id":"work-1"}}}\' ;;',
    '  *"agent list"*) printf \'%s\\n\' \'{"result":{"agents":[]}}\' ;;',
    '  *"agent start"*) printf \'%s\\n\' "$*" >> "$HERDR_STUB_LOG"; printf \'%s\\n\' \'{"error":{"code":"pane_not_found"}}\' >&2; exit 1 ;;',
    '  *) printf \'%s\\n\' \'{}\' ;;',
    'esac',
  ].join('\n'))
  await chmod(script, 0o755)

  const child = spawn(process.execPath, [
    join(process.cwd(), 'node_modules/tsx/dist/cli.mjs'),
    fileURLToPath(new URL('../src/bin.ts', import.meta.url)),
    '--config', folder, '--lane', 'night', '--run', run,
  ], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      HOME: home,
      XDG_STATE_HOME: state,
      HERDR_STUB_LOG: herdrLog,
      PATH: `${bin}:${process.env['PATH'] ?? ''}`,
    },
    stdio: 'ignore',
  })
  return { scratch, state, config, run, taskName, eventLog, herdrLog, child }
}

async function waitForRollover(fixture: DaemonFixture): Promise<Array<Record<string, unknown>>> {
  await new Promise<void>((resolve, reject) => {
    fixture.child.once('spawn', resolve)
    fixture.child.once('error', reject)
  })
  const deadline = Date.now() + 45_000
  while (Date.now() < deadline && fixture.child.exitCode === null) {
    const raw = await readFile(fixture.eventLog, 'utf8').catch(() => '')
    const events = raw.split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>)
    if (events.some((event) => event['kind'] === 'task.abandoned') && events.some((event) =>
      event['kind'] === 'phase.entered' && event['from'] === 'degraded' && event['phase'] === 'dispatching')) return events
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error('Daemon did not abandon the row and return to dispatching')
}

async function stopDaemon(fixture: DaemonFixture, signal: NodeJS.Signals): Promise<void> {
  const waitForExit = () => new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Daemon did not exit after shutdown')), 5_000)
    fixture.child.once('exit', () => { clearTimeout(timeout); resolve() })
  })
  fixture.child.kill(signal)
  await waitForExit()
}

it('runs the daemon entry point with a real queue file and wall-clock retry timing', async () => {
  const fixture = await makeDaemonFixture()
  try {
    const events = await waitForRollover(fixture)
    expect(events.filter((event) => event['kind'] === 'task.abandoned')).toHaveLength(1)
    expect(events.filter((event) => event['kind'] === 'fault.raised')).toHaveLength(1)
    expect((await readFile(fixture.herdrLog, 'utf8')).trim().split('\n')).toHaveLength(2)
    await stopDaemon(fixture, 'SIGTERM')

    const log = await FileEventLog.open(absPath(join(fixture.state, 'positronic', 'nova')), runId(fixture.run))
    try {
      const replayed = await log.replay(EMPTY_RUN_STATE(seedFor(fixture.config)))
      expect(events).toContainEqual(expect.objectContaining({
        kind: 'phase.entered', from: 'degraded', phase: 'dispatching',
      }))
      expect(queueView(replayed)).toMatchObject([{ kind: 'resolved', task: { id: taskId(fixture.taskName) } }])
    } finally {
      await log.close()
    }
  } finally {
    if (fixture.child.exitCode === null) {
      await stopDaemon(fixture, 'SIGKILL')
    }
    await rm(fixture.scratch, { recursive: true, force: true })
  }
}, 55_000)
