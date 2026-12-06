import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, it } from 'vitest'

import { instant, paneId, ruleId, taskId } from '../../../packages/deciding/src/index.js'
import { machineLocks } from '../../../packages/locks/src/index.js'
import { questions, writeConfig } from '../../cli/src/install-config.js'
import { boot } from '../src/main.js'

// a pane that closes is read for its sentinel before the daemon
// files it `pane-closed`, and a sentinel that lands after an abandon still
// counts as the finish.

const TASK = 'closing-task'

async function runningTask(run: string, tasks = [TASK]) {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-daemon-closed-pane-'))
  const home = join(scratch, 'home')
  const folder = join(scratch, 'instance')
  const state = join(scratch, 'state')
  const instanceState = join(state, 'positronic', 'nova')
  await Promise.all([
    mkdir(home), mkdir(folder),
    mkdir(join(instanceState, 'control'), { recursive: true }),
    mkdir(join(instanceState, 'sentinels'), { recursive: true }),
  ])
  const answers = ['nova', folder, 'codex', '', '']
  const config = await questions(async () => answers.shift()!, home)
  config.lanes.push({ name: 'night', at: '23:00', until: '08:00', on: true })
  await writeConfig(config)
  const observed: string[] = []
  const session = await boot(
    ['--config', folder, '--lane', 'night', '--run', run],
    { HOME: home, XDG_STATE_HOME: state },
    {
      locks: machineLocks({ instance: config.name, root: join(state, 'positronic', 'machine', 'locks') }),
      observePane: async (pane) => { observed.push(pane); return { kind: 'closed' } },
    },
  )
  for (const task of tasks) {
    await writeFile(join(instanceState, 'control', `add-${task}.json`), JSON.stringify({
      kind: 'add',
      runId: run,
      task: { id: task, budget: 1, minutes: 5, lock: null, cwd: folder, brief: 'Do the queued work.' },
      origin: { kind: 'human', via: 'cli' },
    }))
  }
  await session.readInputs()
  for (const task of tasks) {
    await session.log.append({
      at: instant(Date.now() - 60_000), kind: 'task.started', task: taskId(task), pane: paneId(`pane-${task}`),
      model: null, effort: null, origin: { kind: 'core', rule: ruleId('daemon-test-start') }, causedBy: null,
    })
  }
  const writeSentinel = (task = TASK) => writeFile(join(instanceState, 'sentinels', `${task}.json`), JSON.stringify({
    task, finished_at: new Date().toISOString(), elapsed_minutes: 1, status: 'done',
    outcome: 'Finished before the pane closed.', next: null,
    checks: [{ kind: 'self-check', name: 'read the result', result: 'passed', evidence: 'Read it.' }],
    produced: [],
  }))
  return { scratch, session, writeSentinel, observed }
}

it('reads a closed pane\'s sentinel before filing it pane-closed', async () => {
  const { scratch, session, writeSentinel } = await runningTask('write-then-close')
  try {
    // The sentinel lands after this tick's input read and before its pane read.
    await writeSentinel()
    await session.observeTasks()

    const events = await session.log.events()
    expect(events.filter((event) => event.kind === 'sentinel.seen').map((event) => event.task)).toEqual([TASK])
    expect(events.some((event) => event.kind === 'task.abandoned')).toBe(false)
    expect(session.state.world.finished).toContain(TASK)
    expect(session.state.abandoned).toEqual([])
  } finally {
    await session.close()
    await rm(scratch, { recursive: true, force: true })
  }
})

it('files a closed pane with no sentinel as pane-closed, and still counts a finish that lands after', async () => {
  const { scratch, session, writeSentinel } = await runningTask('close-then-write')
  try {
    await session.observeTasks()
    let events = await session.log.events()
    expect(events.filter((event) => event.kind === 'task.abandoned')).toEqual([
      expect.objectContaining({ task: TASK, why: 'pane-closed' }),
    ])

    await writeSentinel()
    await session.readInputs()

    events = await session.log.events()
    expect(events.filter((event) => event.kind === 'sentinel.seen').map((event) => event.task)).toEqual([TASK])
    expect(session.state.world.finished).toContain(TASK)
  } finally {
    await session.close()
    await rm(scratch, { recursive: true, force: true })
  }
})

it('skips a second pane whose sentinel was folded while observing the first', async () => {
  const second = 'second-task'
  const { scratch, session, writeSentinel, observed } = await runningTask('close-two', [TASK, second])
  try {
    await Promise.all([writeSentinel(), writeSentinel(second)])
    await session.observeTasks()

    expect(observed).toEqual([`pane-${TASK}`])
    expect(session.state.world.finished).toEqual(expect.arrayContaining([TASK, second]))
  } finally {
    await session.close()
    await rm(scratch, { recursive: true, force: true })
  }
})
