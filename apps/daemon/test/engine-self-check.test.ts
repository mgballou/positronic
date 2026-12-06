import { spawn } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { expect, it } from 'vitest'

import { instant, paneId, ruleId, taskId } from '../../../packages/deciding/src/index.js'
import { questions, writeConfig } from '../../cli/src/install-config.js'
import { boot } from '../src/main.js'

type Fixture = {
  readonly home: string
  readonly state: string
  readonly folder: string
  readonly fakeBin: string
  readonly instanceState: string
  readonly run: string
  readonly task: string
  readonly eventLog: string
  readonly childBin: string
  readonly tsx: string
}

async function writeFakeHerdr(fakeBin: string): Promise<void> {
  const executable = join(fakeBin, 'herdr')
  await writeFile(executable, `#!/bin/sh
case "$3 $4" in
  "pane list") printf '%s\\n' '{"result":{"panes":[{"pane_id":"pane-engine-task"}]}}' ;;
  "pane read") printf '%s\\n' '{"result":{"text":"idle"}}' ;;
  "agent get") printf '%s\\n' '{"result":{"agent":{"pane_id":"fake-chat-pane"}}}' ;;
  *) printf '%s\\n' '{}' ;;
esac
`)
  await chmod(executable, 0o755)
}

async function makeFixture(scratch: string): Promise<Fixture> {
  const home = join(scratch, 'home')
  const state = join(scratch, 'state')
  const folder = join(scratch, 'instance')
  const taskFolder = join(scratch, 'task')
  const fakeBin = join(scratch, 'bin')
  const instanceState = join(state, 'positronic', 'self-check')
  const run = 'self-check-run'
  const task = 'engine-task'
  await Promise.all([
    mkdir(home, { recursive: true }), mkdir(folder), mkdir(taskFolder), mkdir(fakeBin),
    mkdir(join(instanceState, 'control'), { recursive: true }),
    mkdir(join(instanceState, 'sentinels'), { recursive: true }),
  ])
  await writeFakeHerdr(fakeBin)
  await writeFile(join(taskFolder, 'result.md'), 'Produced output.\n')
  const answers = ['self-check', folder, 'codex', '', '']
  const config = await questions(async () => answers.shift()!, home)
  config.lanes.push({ name: 'night', at: '23:00', until: '08:00', on: true })
  await writeConfig(config)
  await writeFile(join(instanceState, 'control', '000-stop.json'), JSON.stringify({
    kind: 'control', verb: 'stop', runId: run, origin: { kind: 'human', via: 'cli' },
  }))
  await writeFile(join(instanceState, 'control', '001-add.json'), JSON.stringify({
    kind: 'add',
    runId: run,
    task: { id: task, budget: 1, minutes: 5, lock: null, cwd: taskFolder, brief: 'Produce result.md.\nFull flow: install and start' },
    origin: { kind: 'human', via: 'cli' },
  }))
  const prepared = await boot(['--config', folder, '--lane', 'night', '--run', run], {
    ...process.env,
    HOME: home,
    PATH: `${fakeBin}:${process.env['PATH'] ?? ''}`,
    XDG_STATE_HOME: state,
  })
  let startedAt = Date.now()
  try {
    await prepared.readInputs()
    startedAt = Date.now()
    await prepared.log.append({
      at: instant(startedAt), kind: 'task.started', task: taskId(task), pane: paneId(`pane-${task}`),
      model: null, effort: null, origin: { kind: 'core', rule: ruleId('daemon-test-start') }, causedBy: null,
    })
  } finally {
    await prepared.close()
  }
  await writeFile(join(instanceState, 'sentinels', `${task}.json`), JSON.stringify({
    task, finished_at: new Date().toISOString(), elapsed_minutes: 1, status: 'done',
    outcome: 'Produced result.md.', next: null,
    produced: [{ kind: 'finding', title: 'Result', path: 'result.md', lead: 'Produced output.' }],
  }))
  // This case tests self-check rejection, so the freshness gate must admit its fixture.
  const fresh = new Date(startedAt + 1000)
  await utimes(join(instanceState, 'sentinels', `${task}.json`), fresh, fresh)
  return {
    home, state, folder, fakeBin, instanceState, run, task,
    eventLog: join(instanceState, 'runs', run, 'log.jsonl'),
    childBin: fileURLToPath(new URL('../src/bin.ts', import.meta.url)),
    tsx: fileURLToPath(new URL('../../../node_modules/tsx/dist/cli.mjs', import.meta.url)),
  }
}

async function eventsUntilFault(path: string): Promise<Array<Record<string, unknown>>> {
  const deadline = Date.now() + 30_000
  let events: Array<Record<string, unknown>> = []
  while (Date.now() < deadline) {
    const raw = await readFile(path, 'utf8').catch(() => '')
    events = raw.split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>)
    if (events.some((event) => event['kind'] === 'fault.raised')) return events
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return events
}

it('checks a real engine task before accepting its done sentinel', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-engine-self-check-'))
  const fixture = await makeFixture(scratch)
  let child: ReturnType<typeof spawn> | undefined
  try {
    child = spawn(process.execPath, [fixture.tsx, fixture.childBin, '--config', fixture.folder, '--lane', 'night', '--run', fixture.run], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        HOME: fixture.home,
        PATH: `${fixture.fakeBin}:${process.env['PATH'] ?? ''}`,
        XDG_STATE_HOME: fixture.state,
      },
      stdio: 'ignore',
    })
    const events = await eventsUntilFault(fixture.eventLog)
    expect(events).toContainEqual(expect.objectContaining({
      kind: 'fault.raised', fault: expect.objectContaining({
        kind: 'sentinel-unreadable', task: fixture.task,
        detail: expect.stringMatching(/missing-self-check.*missing-full-flow/),
      }),
    }))
    expect(events.some((event) => event['kind'] === 'sentinel.seen')).toBe(false)
    expect(events.some((event) => event['kind'] === 'recap.published')).toBe(false)
  } finally {
    if (child !== undefined && child.exitCode === null) {
      const exited = new Promise<void>((resolve) => child!.once('exit', () => resolve()))
      child.kill('SIGTERM')
      await exited
    }
    await rm(scratch, { recursive: true, force: true })
  }
}, 40_000)
