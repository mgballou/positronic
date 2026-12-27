import { spawn } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, beforeEach, expect, it } from 'vitest'

import type { Event, EventDraft, RunSeed, RunState, Task } from '../../../packages/deciding/src/index.js'
import {
  EMPTY_RUN_STATE, absPath, checkBrief, costPerPoint, dollars, eventId, instant, laneId, lockId, mins, percent, ruleId, runId, taskId, zone,
} from '../../../packages/deciding/src/index.js'
import { machineLocks } from '../../../packages/locks/src/index.js'
import type { EventLog } from '../../../packages/store/src/event-log.js'
import { questions, writeConfig } from '../../cli/src/install-config.js'
import { retryNameFor, stuckProposals } from '../src/proposals.js'
import { loadQueueFiles } from '../src/queue-loader.js'
import { repairFor } from '../src/repair-row.js'

const seed: RunSeed = {
  zone: zone('America/New_York'), rate: costPerPoint(0.39), ceiling: percent(85), deadline: null,
  concurrency: 1, idleSpan: mins(20), refill: false, recapWait: mins(10),
}
const origin = { kind: 'core', rule: ruleId('daemon-start-and-supervise') } as const
const box = { root: '', folder: '' }
beforeEach(async () => {
  box.root = await mkdtemp(join(tmpdir(), 'positronic-stuck-proposal-'))
  box.folder = join(box.root, 'instance')
  await mkdir(box.folder)
})
afterEach(async () => { await rm(box.root, { recursive: true, force: true }) })

const taskOf = (id: string, more: Partial<Task> = {}): Task => ({
  id: taskId(id), budget: dollars(5), minutes: mins(90), lock: lockId('a-worktree-lock'), brief: 'Fix the reader.', cwd: absPath(join(box.root, 'work')), ...more,
})
const stateOf = (queue: readonly Task[], more: Partial<RunState> = {}): RunState => ({
  ...EMPTY_RUN_STATE(seed), runId: runId('night-1'), lane: laneId('night'), queue, started: queue.map(({ id }) => id), ...more,
})
function logOf(drafts: readonly EventDraft[] = []) {
  const list = drafts.map((draft, at) => ({ ...draft, id: eventId(`e-${at}`) }) as Event)
  const log: EventLog = {
    events: async () => [...list],
    append: async (draft) => { const event = { ...draft, id: eventId(`e-${list.length}`) } as Event; list.push(event); return event },
    replay: async (state) => state,
  }
  return { log, list }
}
const stuck = (task: string, evidence = 'retry the same command'): EventDraft =>
  ({ at: instant(5_000), kind: 'task.stuck', task: taskId(task), evidence, branch: 'x', lastStatus: null, origin, causedBy: null })
const abandoned = (task: string, why: 'quiet-after-nudge' | 'pane-closed'): EventDraft =>
  ({ at: instant(6_000), kind: 'task.abandoned', task: taskId(task), why, lastSignal: { kind: 'went-working', at: instant(1) }, origin, causedBy: null })
const files = async (place: string): Promise<string[]> => (await readdir(join(box.folder, 'queue', place)).catch(() => [])).sort()
const filer = (log: EventLog) => stuckProposals({ log, folder: box.folder, clock: () => 9_000, locks: machineLocks({ instance: 'nova', root: join(box.root, 'locks') }) })
const file = (log: EventLog, state: RunState) => filer(log)(state)
const briefOf = (name: string) => readFile(join(box.folder, 'queue', 'briefs', `${name}.md`), 'utf8')

it('files one row for a stuck task, with its settings and what was tried, across daemon restarts', async () => {
  const task = taskOf('fix-reader', {
    project: 'reader', class: 'code', pools: ['claude'] as never,
    preconditions: [
      { kind: 'after', tasks: [taskId('earlier')] }, { kind: 'after-pass', tasks: [taskId('reviewed')] }, { kind: 'file-exists', glob: 'ready' },
    ],
    brief: 'Fix the reader within a budget of $5 🤖.\n\n## Check\n```sh\npnpm test reader\n```',
  })
  const { log, list } = logOf([
    { at: instant(1_000), kind: 'task.status_asked', task: task.id, evidence: 'idle 🤖🤖 spend $5', origin, causedBy: null },
    { at: instant(2_000), kind: 'task.approach_asked', task: task.id, evidence: 'monitor the deadline', origin, causedBy: null },
    { at: instant(3_000), kind: 'task.approach_asked', task: taskId('other'), evidence: 'not this one', origin, causedBy: null },
    stuck('fix-reader'),
  ])
  const state = stateOf([task])
  const tick = filer(log)
  await tick(state)
  await tick(state)
  // The task's later abandonment, seen by a restarted daemon, is the same giving up.
  await log.append(abandoned('fix-reader', 'quiet-after-nudge'))
  await file(log, state)

  const name = retryNameFor('night-1', 'fix-reader')
  expect(name).toMatch(/^retry-fix-reader-[0-9a-f]{8}$/)
  expect(await files('night')).toEqual([`${name}.json`])
  expect(JSON.parse(await readFile(join(box.folder, 'queue', 'night', `${name}.json`), 'utf8'))).toEqual([{
    name, retry: { run: 'night-1', lane: 'night', task: 'fix-reader' }, brief: `queue/briefs/${name}.md`, cwd: join(box.root, 'work'), lock: 'a-worktree-lock', budget_minutes: 90, cost_budget: 5,
    project: 'reader', class: 'code', pools: ['claude'], preconditions: [{ kind: 'file-exists', glob: 'ready' }],
  }])
  const brief = await briefOf(name)
  expect(checkBrief(brief)).toMatchObject({ ok: true })
  for (const said of ['asked for its status', '> idle ?? spend $5', 'asked to change its approach', '> monitor the deadline', 'given up as stuck', '> retry the same command', '> Fix the reader within', '```sh\npnpm test reader\n```']) {
    expect(brief).toContain(said)
  }
  expect(brief).not.toContain('not this one')
  expect(list.filter((event) => event.kind === 'daemon.fault_observed')).toEqual([])
})

it('leaves the row to a later run: the run that filed it does not load it, the next one does', async () => {
  const state = stateOf([taskOf('fix-reader')])
  await file(logOf([stuck('fix-reader')]).log, state)
  const options = { folder: box.folder, lane: 'night', home: box.root, now: instant(9_000) }
  expect(await loadQueueFiles(logOf().log, state, options)).toMatchObject({ added: 0, refused: 0 })
  expect(await loadQueueFiles(logOf().log, stateOf([], { runId: runId('night-2') }), options)).toMatchObject({ added: 1, refused: 0 })
})

it('archives the row when the task finishes after all', async () => {
  const task = taskOf('fix-reader'), { log } = logOf([stuck('fix-reader')]), state = stateOf([task])
  const tick = filer(log)
  await tick(state)
  const done = { ...state, world: { ...state.world, finished: [task.id] } }
  await rm(join(box.folder, 'queue', 'briefs', `${retryNameFor('night-1', 'fix-reader')}.md`))
  await file(log, done)
  await tick(done)
  const name = retryNameFor('night-1', 'fix-reader')
  expect(await files('night')).toEqual([])
  expect(await files('archive')).toEqual([`${name}.json`])
})

it('files for a task let go as quiet, but not for a closed pane, a finished task, or one a resume carries on', async () => {
  const resumed = taskOf('resumed'), quiet = taskOf('quiet')
  const { log } = logOf(['quiet', 'closed', 'done', 'resumed'].map((id) => abandoned(id, id === 'closed' ? 'pane-closed' : 'quiet-after-nudge')))
  const state = stateOf([quiet, taskOf('closed'), taskOf('done'), resumed, taskOf('resumed-resume', { resumeOf: resumed.id })])
  await file(log, { ...state, world: { ...state.world, finished: [taskId('done')] } })
  expect(await files('night')).toEqual([`${retryNameFor('night-1', 'quiet')}.json`])
  // The child is the last attempt, and shares its parent's name.
  await file(logOf([abandoned('resumed-resume', 'quiet-after-nudge')]).log, state)
  expect(await files('night')).toContain(`${retryNameFor('night-1', 'resumed')}.json`)
})

it('files nothing for a retry that got stuck again', async () => {
  const first = stateOf([taskOf('fix-reader')]), name = retryNameFor('night-1', 'fix-reader')
  await file(logOf([stuck('fix-reader')]).log, first)
  const again = stateOf([taskOf(name, { brief: `queue/briefs/${name}.md` })], { runId: runId('night-2') })
  await file(logOf([stuck(name)]).log, again)
  expect(await files('night')).toEqual([`${name}.json`])
})

it('files nothing for a stuck repair, which belongs to the run that filed it', async () => {
  const { id } = repairFor('night-1', 'acme/reader', 'main')
  await file(logOf([stuck(id)]).log, stateOf([taskOf(id)]))
  expect(await files('night')).toEqual([])
})

it('keeps one outstanding retry when later runs load the unchanged original', async () => {
  const folder = box.folder
  await mkdir(join(folder, 'queue', 'night'), { recursive: true })
  await writeFile(join(folder, 'queue', 'night', 'reader.json'), JSON.stringify([
    { name: 'reader', brief: 'Fix the reader.', cwd: folder, budget_minutes: 20 },
  ]))
  const options = { folder, lane: 'night', home: box.root, now: instant(9_000) }
  for (const [id, expected] of [['night-1', 1], ['night-2', 2], ['night-3', 2]] as const) {
    const { log } = logOf()
    const loaded = await loadQueueFiles(log, stateOf([], { runId: runId(id) }), options)
    expect(loaded.added).toBe(expected)
    await log.append(stuck('reader', `Attempt in ${id}`))
    await file(log, loaded.state)
  }
})

it('reports a collision and leaves the other row in place when the task finishes', async () => {
  const task = taskOf('fix-reader'), state = stateOf([task])
  const path = join(box.folder, 'queue', 'night', `${retryNameFor('night-1', 'fix-reader')}.json`)
  await mkdir(join(box.folder, 'queue', 'night'), { recursive: true })
  const other = JSON.stringify([{ name: 'another-task', brief: 'Read the report.' }])
  await writeFile(path, other)
  const { log, list } = logOf([stuck('fix-reader')])
  await file(log, state)
  await file(log, { ...state, world: { ...state.world, finished: [task.id] } })
  expect({
    row: await readFile(path, 'utf8').catch(() => null),
    faults: list.filter((event) => event.kind === 'daemon.fault_observed'),
  }).toMatchObject({ row: other, faults: [{ operation: 'stuck proposal', message: expect.stringContaining('name') }] })
})

it('does not retry a loaded retry after its brief disappears', async () => {
  const name = retryNameFor('night-1', 'fix-reader')
  await file(logOf([stuck('fix-reader')]).log, stateOf([taskOf('fix-reader')]))
  await rm(join(box.folder, 'queue', 'briefs', `${name}.md`))
  const { log } = logOf()
  const loaded = await loadQueueFiles(log, stateOf([], { runId: runId('night-2') }), {
    folder: box.folder, lane: 'night', home: box.root, now: instant(9_000),
  })
  expect(loaded.added).toBe(1)
  await log.append(stuck(name))
  await file(log, loaded.state)
  expect(await files('night')).toEqual([`${name}.json`])
})

it('serializes overlapping filings for the same original in two runs', async () => {
  const task = taskOf('reader')
  const first = file(logOf([stuck('reader')]).log, stateOf([task]))
  const second = file(logOf([stuck('reader')]).log, stateOf([task], { runId: runId('night-2') }))
  await Promise.all([first, second])
  expect(await files('night')).toHaveLength(1)
})

it('finds an outstanding retry moved to pending and leaves its owner intact', async () => {
  const task = taskOf('reader'), name = retryNameFor('night-1', 'reader')
  await file(logOf([stuck('reader')]).log, stateOf([task]))
  const row = await readFile(join(box.folder, 'queue', 'night', `${name}.json`), 'utf8')
  await rm(join(box.folder, 'queue', 'night', `${name}.json`))
  await mkdir(join(box.folder, 'queue', 'pending'))
  await writeFile(join(box.folder, 'queue', 'pending', `${name}.json`), row)
  const state = stateOf([task], { runId: runId('night-2') })
  const { log } = logOf([abandoned('reader', 'quiet-after-nudge')])
  await file(log, state)
  await file(log, { ...state, world: { ...state.world, finished: [task.id] } })
  expect(await files('night')).toEqual([])
  expect(await files('pending')).toEqual([`${name}.json`])
})

it.each(['night', 'noon'])('refuses a foreign row in %s even if the generated brief still matches', async (lane) => {
  const task = taskOf('reader'), state = stateOf([task]), { log, list } = logOf([stuck('reader')])
  const name = retryNameFor('night-1', 'reader')
  await file(log, state)
  const path = join(box.folder, 'queue', 'night', `${name}.json`)
  const other = JSON.stringify([{ name, brief: `queue/briefs/${name}.md`, cwd: box.folder }])
  await rm(path)
  await mkdir(join(box.folder, 'queue', lane), { recursive: true })
  const collision = join(box.folder, 'queue', lane, `${name}.json`)
  await writeFile(collision, other)
  await file(log, state)
  await file(log, { ...state, world: { ...state.world, finished: [task.id] } })
  expect(await readFile(collision, 'utf8')).toBe(other)
  expect(list.filter((event) => event.kind === 'daemon.fault_observed')).toHaveLength(1)
})

it('keeps long names apart and logs a row it cannot file once', async () => {
  const long = 'a-task-name-that-is-very-long-'
  const names = ['a', 'b'].map((suffix) => retryNameFor('night-1', long + suffix))
  expect(new Set(names).size).toBe(2)
  for (const name of names) expect(name.length).toBeLessThanOrEqual(32)

  await writeFile(join(box.folder, 'queue'), 'a file where the folder goes')
  const { log, list } = logOf([stuck('fix-reader')])
  const tick = filer(log)
  await tick(stateOf([taskOf('fix-reader')]))
  await tick(stateOf([taskOf('fix-reader')]))
  expect(list.filter((event) => event.kind === 'daemon.fault_observed')).toMatchObject([{ operation: 'stuck proposal', task: 'fix-reader' }])
})

const fakeHerdr = String.raw`import { readFile, writeFile } from 'node:fs/promises'
const args = process.argv.slice(2), command = args[0] === '--session' ? args.slice(2) : args
const path = process.env['FAKE_HERDR_NAMES']!
const names = await readFile(path, 'utf8').then((text) => JSON.parse(text) as string[]).catch(() => [] as string[])
const json = (result: unknown) => process.stdout.write(JSON.stringify({ result }))
const verb = command.slice(0, 2).join(' ')
if (verb === 'workspace create') {
  const name = command[command.indexOf('--label') + 1]!
  await writeFile(path, JSON.stringify([...names, name]))
  json({ root_pane: { pane_id: 'fake:' + name }, workspace: { workspace_id: 'workspace:' + name } })
} else if (verb === 'agent get') json({ agent: { name: 'nova', agent_status: 'idle' } })
else if (verb === 'agent list') json({ agents: names.map((name) => ({ name, pane_id: 'fake:' + name })) })
else if (verb === 'pane list') json({ panes: names.map((name) => ({ pane_id: 'fake:' + name })) })
else if (verb === 'pane read') json({ text: 'Still busy: retry the same command' })
else json({})
`

it('a spawned daemon files a stuck row and does not start it itself', async () => {
  const home = join(box.root, 'home'), state = join(box.root, 'state'), bin = join(box.root, 'bin')
  const control = join(state, 'positronic', 'nova', 'control'), log = join(state, 'positronic', 'nova', 'runs', 'stuck-run', 'log.jsonl')
  await Promise.all([mkdir(home), mkdir(bin), mkdir(control, { recursive: true })])
  await writeFile(join(box.root, 'herdr.ts'), fakeHerdr)
  await writeFile(join(bin, 'herdr'), `#!/bin/sh\nexec node --experimental-strip-types "${join(box.root, 'herdr.ts')}" "$@"\n`)
  await chmod(join(bin, 'herdr'), 0o755)
  const answers = ['nova', box.folder, 'codex', '', '']
  const config = await questions(async () => answers.shift()!, home)
  // Two seats, so nothing but the loader's rule keeps this run from starting the row it filed.
  // The daemon runs on the real clock, so the lane opens this hour: a fixed end refuses the 60-minute row in its last hour.
  const hour = (ahead: number) => `${String((new Date().getHours() + ahead) % 24).padStart(2, '0')}:00`
  config.lanes.push({ name: 'night', at: hour(0), until: hour(12), on: true, concurrency: 2 })
  await writeConfig(config)
  await writeFile(join(control, '001-queue-edit.json'), JSON.stringify({
    kind: 'add', runId: 'stuck-run', origin: { kind: 'human', via: 'cli' },
    task: { id: 'busy-row', budget: 1, minutes: 60, lock: null, cwd: box.folder, brief: 'Repeat the same busy action.' },
  }))
  const child = spawn(process.execPath, [
    '--import', 'tsx', fileURLToPath(new URL('../src/bin.ts', import.meta.url)), '--config', box.folder, '--lane', 'night', '--run', 'stuck-run',
  ], {
    env: { ...process.env, HOME: home, PATH: `${bin}:${process.env['PATH'] ?? ''}`, XDG_STATE_HOME: state, FAKE_HERDR_NAMES: join(box.root, 'names.json') },
    stdio: 'ignore',
  })
  const exited = new Promise<void>((done) => { child.once('exit', () => done()) })
  const events = async () => (await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean).map((line) => JSON.parse(line) as Event)
  const name = retryNameFor('stuck-run', 'busy-row')
  try {
    while (child.exitCode === null && !(await files('night')).includes(`${name}.json`)) await new Promise((done) => setTimeout(done, 50))
    // Three more seconds of one-second ticks in which the run could have loaded it.
    await new Promise((done) => setTimeout(done, 3_000))
    expect(await files('night')).toEqual([`${name}.json`])
    expect(await briefOf(name)).toContain('> Still busy: retry the same command')
    expect(await briefOf(name)).toContain('> Repeat the same busy action.')
    const seen = await events()
    expect(seen.filter((event) => event.kind === 'task.stuck')).toHaveLength(1)
    expect(seen.filter((event) => event.kind === 'queue.edited' && event.edit.kind === 'add').length).toBe(1)
    expect(seen.filter((event) => event.kind === 'daemon.fault_observed' && event.operation === 'stuck proposal')).toEqual([])
  } finally {
    child.kill('SIGTERM')
    await exited
  }
}, 120_000)
