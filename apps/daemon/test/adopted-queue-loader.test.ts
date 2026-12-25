import { spawn, spawnSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, expect, it } from 'vitest'

import { questions, writeConfig } from '../../cli/src/install-config.js'
import { withoutStopTimes } from './support/no-stop-time.js'
import { runnerRoleBounds, taskRoleBounds } from '../../../packages/deciding/src/roles.js'
import { waitForProgress } from './support/progress-wait.js'

/**
 * a daemon run over an adopted instance reads `queue/<lane>/*.json`
 * into the run and starts its rows through herdr. The test runs the real daemon
 * entry point (`bin.ts`, which calls `boot` and its tick loop) over a real adopted
 * fixture folder, with a fake `herdr` on PATH. Nothing here waits on wall time:
 * each step waits on a log event or a herdr call.
 */

type HerdrCall = { readonly command: string; readonly args: readonly string[] }
type LogEvent = {
  readonly kind: string
  readonly task?: string
  readonly prompt?: string
  readonly status?: string
  readonly row?: string
  readonly why?: unknown
  readonly fault?: unknown
  readonly file?: string
  readonly edit?: { readonly kind: string; readonly task?: { readonly id: string }; readonly origin?: { readonly source?: string } }
}

type Fixture = {
  readonly scratch: string
  readonly home: string
  readonly folder: string
  readonly state: string
  readonly fakeBin: string
  readonly queue: string
  readonly done: string
  readonly work: string
  readonly eventLog: string
  readonly calls: string
  readonly run: string
}

let current: Fixture | undefined
const scratches: string[] = []
const children: ReturnType<typeof spawn>[] = []

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null) {
      child.kill('SIGKILL')
      await new Promise<void>((resolve) => child.once('exit', () => resolve()))
    }
  }
  for (const scratch of scratches.splice(0)) await rm(scratch, { recursive: true, force: true })
})

const row = (name: string, work: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  name,
  brief: `Do ${name}.`,
  cwd: join(work, name),
  lock: null,
  plan_minutes: 30,
  budget_minutes: 60,
  cost_budget: 1,
  kind: 'sprint',
  on_blocked: 'skip',
  agent: { kind: 'claude', model: 'claude-sonnet-5-5', effort: 'high' },
  ...extra,
})

async function makeFixture(): Promise<Fixture> {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-adopted-queue-loader-'))
  scratches.push(scratch)
  const home = join(scratch, 'home')
  const folder = join(scratch, 'instance')
  const state = join(scratch, 'state')
  const fakeBin = join(scratch, 'fake-bin')
  const work = join(scratch, 'work')
  const queue = join(folder, 'queue', 'night')
  const done = join(folder, 'var', 'dispatch', 'done')
  const run = 'adopted-loader'
  await Promise.all([
    mkdir(home, { recursive: true }), mkdir(fakeBin, { recursive: true }), mkdir(queue, { recursive: true }),
    mkdir(done, { recursive: true }), mkdir(join(folder, 'queue', 'other'), { recursive: true }),
    ...['alpha-row', 'beta-repo', 'gamma-row', 'delta-row', 'stray-row'].map((name) => mkdir(join(work, name), { recursive: true })),
    writeFile(join(scratch, 'panes.json'), JSON.stringify([{ pane_id: 'nova' }])),
  ])
  const answers = ['nova', folder, 'claude', 'claude', 'night@00:00-23:59']
  // What adopt carries from the old engine's `prompts`: the done contract, the run pane's opening text, its skills.
  await writeConfig({
    ...withoutStopTimes(await questions(async () => answers.shift()!, home)),
    prompts: { task: DONE_CONTRACT, assistant: RUN_PREAMBLE, skills: { 'lane-wake': 'waking-in-a-lane' } },
  })
  // Adopted rows name their brief by a path relative to the instance.
  await mkdir(join(folder, 'queue', 'briefs'), { recursive: true })
  await writeFile(join(folder, 'queue', 'briefs', 'alpha-row.md'), '# Alpha\n\nGoal: do alpha.\n')

  // The adopted queue: a bare object with `tasks`, a second file whose row waits on the first file's row,
  // a file of rows the daemon cannot map, and a lane the run does not name.
  await writeFile(join(queue, 'tasks.json'), JSON.stringify({
    comment: 'lane file',
    tasks: [row('alpha-row', work, { brief: 'queue/briefs/alpha-row.md' }), row('beta-row', work, { cwd: join(work, 'beta-repo'), lock: 'beta-repo' })],
  }))
  await writeFile(join(queue, 'zz-extra.json'), JSON.stringify([
    row('gamma-row', work, { preconditions: [{ kind: 'after', tasks: ['alpha-row'] }] }),
  ]))
  await writeFile(join(queue, 'aa-bad.json'), JSON.stringify([
    Object.fromEntries(Object.entries(row('nocwd-row', work)).filter(([key]) => key !== 'cwd')),
    row('badkind-row', work, { agent: { kind: 'no-such-harness' } }),
  ]))
  await writeFile(join(folder, 'queue', 'other', 'tasks.json'), JSON.stringify([row('stray-row', work)]))

  const fakeScript = join(scratch, 'fake-herdr.ts')
  await writeFile(fakeScript, fakeHerdrSource)
  await writeFile(join(fakeBin, 'herdr'), `#!/bin/sh\nexec "${process.execPath}" "${join(process.cwd(), 'node_modules/tsx/dist/cli.mjs')}" "${fakeScript}" "$@"\n`)
  await chmod(join(fakeBin, 'herdr'), 0o755)
  return {
    scratch, home, folder, state, fakeBin, queue, done, work, run,
    eventLog: join(state, 'positronic', 'nova', 'runs', run, 'log.jsonl'),
    calls: join(scratch, 'herdr.jsonl'),
  }
}

function spawnDaemon(fixture: Fixture): ReturnType<typeof spawn> {
  const child = spawn(process.execPath, [
    '--import', 'tsx', fileURLToPath(new URL('../src/bin.ts', import.meta.url)),
    '--config', fixture.folder, '--lane', 'night', '--run', fixture.run,
  ], {
    cwd: process.cwd(),
    env: {
      ...process.env, HOME: fixture.home, XDG_STATE_HOME: fixture.state,
      PATH: `${fixture.fakeBin}:${process.env['PATH'] ?? ''}`,
      FAKE_HERDR_CALLS: fixture.calls, FAKE_HERDR_PANES: join(fixture.scratch, 'panes.json'),
    },
    stdio: 'ignore',
  })
  children.push(child)
  return child
}

async function stopDaemon(child: ReturnType<typeof spawn>): Promise<void> {
  if (child.exitCode !== null) return
  const exited = new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Daemon did not stop')), 10_000)
    child.once('exit', () => { clearTimeout(timeout); resolve() })
  })
  child.kill('SIGTERM')
  await exited
}

/**
 * Waits while the daemon's event log grows. The fake herdr's call log is not progress: the daemon
 * polls `pane list` and `pane read` every second, so it grows while a row is stuck.
 */
async function waitFor<T>(
  child: ReturnType<typeof spawn>, read: () => Promise<T>, ready: (value: T) => boolean, description: string,
): Promise<T> {
  const progressFiles = current === undefined ? [] : [current.eventLog]
  try {
    return await waitForProgress(child, read, ready, progressFiles, description)
  } catch (error) {
    const seen = current === undefined ? [] : (await readEvents(current)).map((event) => `${event.kind}${event.task === undefined ? '' : ` ${event.task}`}${event.row === undefined ? '' : ` ${event.row}: ${String(event.why)}`}${event.kind === 'run.no_room' ? ` ${JSON.stringify(event.why)}` : ''}${event.kind === 'fault.raised' ? ` ${JSON.stringify(event.fault)}` : ''}`)
    throw new Error(`${error instanceof Error ? error.message : String(error)}; log:\n${seen.join('\n')}`)
  }
}

const jsonLines = async <T>(path: string): Promise<T[]> =>
  (await readFile(path, 'utf8').catch(() => '')).split('\n').filter(Boolean).map((line) => JSON.parse(line) as T)
const readEvents = (fixture: Fixture) => jsonLines<LogEvent>(fixture.eventLog)
const readCalls = (fixture: Fixture) => jsonLines<HerdrCall>(fixture.calls)

/** The task each `herdr workspace create` opened, in call order. */
const startedTasks = (calls: readonly HerdrCall[]): string[] =>
  calls.filter((call) => call.command === 'workspace create').map((call) => call.args[call.args.indexOf('--label') + 1]!)
const addedTasks = (events: readonly LogEvent[]): string[] =>
  events.filter((event) => event.kind === 'queue.edited' && event.edit?.kind === 'add').map((event) => event.edit!.task!.id)

const finish = async (fixture: Fixture, task: string, status: 'done' | 'blocked' = 'done'): Promise<void> => {
  const record = join(fixture.done, `${task}.json`)
  // What the old engine's `sentinel.py` writes: no `checks`, a report with no `path`, a field Positronic does not keep.
  await writeFile(record, JSON.stringify({
    task, finished_at: new Date().toISOString(), elapsed_minutes: 1, status, outcome: `Did ${task}.`, next: null,
    produced: [{ kind: 'report', title: `${task} notes`, url: 'https://example.invalid/notes' }], linear_comment: 'posted',
  }))
  // The sentinel must be newer than the task's start.
  const fresh = new Date(Date.now() + 2_000)
  await utimes(record, fresh, fresh)
}
const DONE_CONTRACT = 'The sentinel is the only evidence you finished. Write it last with scripts/sentinel.py.'
const RUN_PREAMBLE = 'You are the desk for this instance.'
/** Every `agent prompt` sent to the run pane, in order. */
const runPanePrompts = (calls: readonly HerdrCall[]): string[] =>
  calls.filter((call) => call.command === 'agent prompt' && call.args[2] === 'nova-runner').map((call) => call.args[3] ?? '')
/** The text of the first `agent prompt` sent to a task's pane. */
const promptTo = (calls: readonly HerdrCall[], task: string): string | undefined =>
  calls.find((call) => call.command === 'agent prompt' && call.args[2] === task)?.args[3]
const refusalOf = (events: readonly LogEvent[], task: string): unknown[] =>
  events.filter((event) => event.kind === 'run.no_room' && event.task === task).map((event) => event.why)

const notices = (calls: readonly HerdrCall[]) => runPanePrompts(calls).filter(text => text.includes('Queue rows refused'))

async function checkFirstRefusals(fixture: Fixture, waiting: readonly LogEvent[]): Promise<void> {
  // (e) rows the daemon cannot map are refused with the row id and the file, never dropped silently.
  const refused = waiting.filter((event) => event.kind === 'queue.rowRefused')
  expect(refused.map((event) => event.row).sort()).toEqual(['badkind-row', 'nocwd-row'])
  for (const event of refused) expect(String(event.why)).toContain('queue/night/aa-bad.json')
  expect(String(refused.find((event) => event.row === 'nocwd-row')!.why)).toContain('cwd')
  expect(String(refused.find((event) => event.row === 'badkind-row')!.why)).toContain('agent')

  const firstBatch = notices(await readCalls(fixture))
  expect(firstBatch).toHaveLength(1)
  for (const event of refused) expect(firstBatch[0]).toContain(`${event.row}: ${String(event.why)}`)
}

it('checks the same file before a run and reports all refused rows together when none load', async () => {
  const fixture = await makeFixture()
  current = fixture
  const path = join(fixture.queue, 'tasks.json')
  await writeFile(join(fixture.queue, 'aa-bad.json'), '[]')
  await writeFile(join(fixture.queue, 'zz-extra.json'), '[]')
  await writeFile(path, JSON.stringify({ tasks: [
    row('wrong-lock', fixture.work, { cwd: fixture.folder, lock: 'other-repo' }),
    row('missing-folder', fixture.work, { cwd: null }),
  ] }))
  const check = spawnSync(process.execPath, [
    '--import', 'tsx', fileURLToPath(new URL('../../cli/src/bin.ts', import.meta.url)), 'queue', 'check', path,
  ], { encoding: 'utf8', env: { ...process.env, HOME: fixture.home }, timeout: 30_000 })
  expect(check.status).toBe(1)
  const child = spawnDaemon(fixture)
  const events = await waitFor(child, () => readEvents(fixture),
    seen => seen.some(event => event.kind === 'prompt.sent' && event.prompt === 'queue-refused'), 'the refusal prompt')
  const refused = events.filter(event => event.kind === 'queue.rowRefused')
  expect(refused.map(event => event.row)).toEqual(['wrong-lock', 'missing-folder'])
  const lines = refused.map(event => `${event.row}: ${String(event.why)}`)
  expect(check.stdout).toBe(lines.map(line => `queue.rowRefused ${line}\n`).join(''))
  const batch = notices(await readCalls(fixture))
  expect(batch).toHaveLength(1)
  expect(batch[0]).toContain(lines.join('\n'))
  expect(addedTasks(events)).toEqual([])
})

it('starts adopted queue rows through herdr, holds an after row, takes a late file and adds nothing twice', async () => {
  const fixture = await makeFixture()
  current = fixture
  const first = spawnDaemon(fixture)

  // (a) the first row starts through herdr. One lane seat means the rest wait their turn, in file order.
  const started = await waitFor(first, () => readCalls(fixture), (calls) => startedTasks(calls).length >= 1, 'the first row to start')
  expect(startedTasks(started)).toEqual(['alpha-row'])
  // Its pane knows which instance it serves, so `positronic answer` and `positronic stop` need no flag.
  const created = started.find((call) => call.command === 'workspace create')!
  expect(created.args).toContain('POSITRONIC_INSTANCE=nova')
  // Its prompt opens with the done contract and carries the brief file's text, not its bare path.
  const prompted = await waitFor(first, () => readCalls(fixture), (calls) => promptTo(calls, 'alpha-row') !== undefined, 'the first row to be prompted')
  expect(promptTo(prompted, 'alpha-row')).toBe(`${DONE_CONTRACT}\n\n${taskRoleBounds('nova')}\n\nYou are the agent for task alpha-row.\n\nYour brief, from ${join(fixture.folder, 'queue', 'briefs', 'alpha-row.md')}:\n\n# Alpha\n\nGoal: do alpha.`)

  // The run pane is woken for the lane once, with the whole prompt: the config's opening
  // text, the subject, the body, and the line naming the instance's skill.
  const woken = await waitFor(first, () => readCalls(fixture), (calls) => runPanePrompts(calls).length > 0, 'the lane wake')
  const wake = runPanePrompts(woken)[0]!
  expect(wake.startsWith(`You are the desk for this instance.\n\n${runnerRoleBounds('nova')}\n\nStart the run for this lane\n\nIt's `), wake).toBe(true)
  expect(wake).toContain(`the night lane is starting. The run id is ${fixture.run}.`)
  // It counts the rows the lane's queue held at the first read: alpha, beta and gamma load; nocwd and badkind are refused.
  expect(wake).toContain(`The queue is at ${join(fixture.folder, 'queue', 'night')} and it holds 3 tasks.`)
  expect(wake).toMatch(/Run what is queued for this lane, in order\. Answer with the `waking-in-a-lane` skill\.$/)

  // (b) gamma waits on alpha; beta waits for the seat. Both were judged, and refused for those two reasons.
  const waiting = await waitFor(first, () => readEvents(fixture),
    (events) => refusalOf(events, 'gamma-row').length > 0 && refusalOf(events, 'beta-row').length > 0, 'both waiting rows to be judged')
  expect(refusalOf(waiting, 'gamma-row')).toContain('precondition-unmet')
  expect(refusalOf(waiting, 'beta-row')).toContain('at-the-lane-cap')

  await checkFirstRefusals(fixture, waiting)

  // (c) a file added while the run is live is read on a later tick.
  await writeFile(join(fixture.queue, 'mid-run.json'), JSON.stringify([
    row('delta-row', fixture.work),
    row('late-row', fixture.work, { cwd: fixture.folder, lock: 'other-repo' }),
  ]))
  const events = await waitFor(first, () => readEvents(fixture), (seen) => addedTasks(seen).includes('delta-row'), 'the late file to be read')

  const batches = notices(await waitFor(first, () => readCalls(fixture), calls => notices(calls).length >= 2, 'the new refusal'))
  expect(batches[1]).toContain('late-row: queue/night/mid-run.json#2: foreignTarget: cwd resolves to instance but lock names other-repo')
  expect(batches[1]).not.toContain('nocwd-row')

  // A lane the run does not name is not read, and every add comes from the queue-file source.
  expect(addedTasks(events)).toEqual(expect.arrayContaining(['alpha-row', 'beta-row', 'gamma-row', 'delta-row']))
  expect(addedTasks(events)).not.toContain('stray-row')
  expect(events.some((event) => event.row === 'stray-row')).toBe(false)
  expect(events.filter((event) => event.kind === 'queue.edited' && event.edit?.kind === 'add')
    .every((event) => event.edit?.origin?.source === 'queue-file')).toBe(true)

  // (d) a restart over the same run log adds nothing twice. A row added after the restart proves the new daemon read the queue.
  await stopDaemon(first)
  const before = addedTasks(await readEvents(fixture))
  const second = spawnDaemon(fixture)
  await writeFile(join(fixture.queue, 'zzz-after-restart.json'), JSON.stringify([row('marker-row', fixture.work, { cwd: join(fixture.work, 'stray-row') })]))
  await waitFor(second, async () => addedTasks(await readEvents(fixture)), (added) => added.includes('marker-row'), 'the restarted daemon to read the queue')
  const after = addedTasks(await readEvents(fixture))
  expect(after.filter((id) => id !== 'marker-row').sort()).toEqual([...before].sort())
  expect(new Set(after).size).toBe(after.length)
  expect(startedTasks(await readCalls(fixture))).toEqual(['alpha-row'])
  // The restarted daemon does not wake the lane again: the first send landed.
  expect(runPanePrompts(await readCalls(fixture)).filter((text) => text.includes('Start the run for this lane'))).toHaveLength(1)
  expect((await readEvents(fixture)).filter((event) => event.kind === 'prompt.sent' && event.prompt === 'lane-wake')).toHaveLength(1)

  expect(notices(await readCalls(fixture))).toHaveLength(2)

  // (b) once alpha's completion record lands in var/dispatch/done/ the seat frees: beta starts, and gamma follows beta.
  await finish(fixture, 'alpha-row')
  await waitFor(second, () => readCalls(fixture), (calls) => startedTasks(calls).includes('beta-row'), 'beta to start after alpha finished')
  // beta's agent writes the old engine's `blocked` record. The old engine took that as the task's end
  // and went on; so does the run, where one blocked record used to hold it in `escalating`.
  await finish(fixture, 'beta-row', 'blocked')
  const last = await waitFor(second, () => readCalls(fixture), (calls) => startedTasks(calls).includes('gamma-row'), 'gamma to start after alpha and beta finished')
  expect(startedTasks(last)).toEqual(['alpha-row', 'beta-row', 'gamma-row'])
  const ended = await readEvents(fixture)
  expect(ended.filter((event) => event.kind === 'sentinel.seen').map((event) => [event.task, event.status ?? 'done']))
    .toEqual([['alpha-row', 'done'], ['beta-row', 'blocked']])
  expect(ended.some((event) => event.kind === 'fault.raised')).toBe(false)
  // Each finished task's pane is closed and its record filed under done/archive/, as the old engine did.
  // alpha started under the first daemon, so the second knows only its pane; beta's workspace it opened itself.
  expect(last.filter((call) => call.command === 'pane close' || call.command === 'workspace close').map((call) => call.args.at(-1)))
    .toEqual(['task-alpha-row', 'workspace-beta-row'])
  expect((await readdir(fixture.done)).filter((name) => name.endsWith('.json'))).toEqual([])
  expect((await readdir(join(fixture.done, 'archive'))).sort()).toEqual(['alpha-row.json', 'beta-row.json'])
  // A finish whose cleanup is done is retired once, so no later pass cleans up after it again.
  expect(ended.filter((event) => event.kind === 'agent.retired').map((event) => event.task)).toEqual(['alpha-row', 'beta-row'])

  // Every row finished, the run asks its pane for the recap: a kind the decision asks for,
  // sent through the same route as the lane wake, naming the recap file the daemon wrote.
  const finished = new Set(['alpha-row', 'beta-row'])
  const asksForRecap = (calls: readonly HerdrCall[]) => runPanePrompts(calls).some((text) => text.includes('Publish the recap'))
  for (;;) {
    const calls = await waitFor(second, () => readCalls(fixture),
      (seen) => asksForRecap(seen) || startedTasks(seen).some((task) => !finished.has(task)), 'a row to finish or the recap to be asked for')
    if (asksForRecap(calls)) break
    for (const task of startedTasks(calls).filter((name) => !finished.has(name))) {
      finished.add(task)
      await finish(fixture, task)
    }
  }
  const recap = runPanePrompts(await readCalls(fixture)).find((text) => text.includes('Publish the recap'))!
  expect(recap).toMatch(/^You are the desk for this instance\.\n\nPublish the recap\n\nThe night run has finished and the recap is rendered at /)
  expect(recap).toContain(join(fixture.state, 'positronic', 'nova', 'recaps', `${fixture.run}.json`))
  // The daemon logs the send after herdr returns, so the call can be on record before the event is.
  const recapSent = (events: readonly LogEvent[]) => events.some((event) => event.kind === 'prompt.sent' && event.prompt === 'build-recap')
  expect(recapSent(await waitFor(second, () => readEvents(fixture), recapSent, 'the recap prompt to be logged'))).toBe(true)
  await stopDaemon(second)
}, 360_000)

it('loads pending rows for its lane, skips a row the old engine finished, and holds on an unreadable file until it reads', async () => {
  const fixture = await makeFixture()
  current = fixture
  const names = ['epsilon-row', 'old-row', 'pend-row', 'elsewhere-row', 'fixed-row']
  await Promise.all(names.map((name) => mkdir(join(fixture.work, name), { recursive: true })))
  await Promise.all(['tasks.json', 'zz-extra.json', 'aa-bad.json'].map((name) => rm(join(fixture.queue, name))))
  await mkdir(join(fixture.folder, 'queue', 'pending'), { recursive: true })
  // old-row finished under the old engine, so epsilon's `after` on it is already met and old-row is not queued again.
  await writeFile(join(fixture.done, 'old-row.json'), JSON.stringify({ task: 'old-row', status: 'done' }))
  await writeFile(join(fixture.queue, 'tasks.json'), JSON.stringify([
    row('old-row', fixture.work),
    row('epsilon-row', fixture.work, { preconditions: [{ kind: 'after', tasks: ['old-row'] }] }),
  ]))
  // Rows written the old engine's way. A cwd under `~/`, a
  // precondition with a `why` note, and a worktree whose lock is a free name all load. A row that
  // starts in the instance folder itself and locks another repo is still refused, as core refused it.
  await mkdir(join(fixture.home, 'work', 'home-row'), { recursive: true })
  await mkdir(join(fixture.work, 'arcade-push-f4ee6ae'), { recursive: true })
  await writeFile(join(fixture.queue, 'zz-legacy.json'), JSON.stringify([
    row('home-row', fixture.work, { cwd: '~/work/home-row' }),
    row('noted-row', fixture.work, { cwd: join(fixture.work, 'epsilon-row'), preconditions: [{ kind: 'always', why: 'Runs any night.' }] }),
    row('worktree-row', fixture.work, { cwd: join(fixture.work, 'arcade-push-f4ee6ae'), lock: 'arcade-ch1' }),
    row('desk-row', fixture.work, { cwd: fixture.folder, lock: 'other-repo' }),
  ]))
  await writeFile(join(fixture.queue, 'broken.json'), '{ not json')
  // A pending file may be one row. One naming another lane belongs to that lane's run.
  await writeFile(join(fixture.folder, 'queue', 'pending', 'one.json'), JSON.stringify(row('pend-row', fixture.work, { lane: 'night' })))
  await writeFile(join(fixture.folder, 'queue', 'pending', 'two.json'), JSON.stringify(row('elsewhere-row', fixture.work, { lane: 'day' })))
  const child = spawnDaemon(fixture)

  const events = await waitFor(child, () => readEvents(fixture),
    (seen) => seen.some((event) => event.kind === 'queue.fileRefused') && addedTasks(seen).includes('pend-row'), 'the unreadable file and the pending row')
  expect(events.find((event) => event.kind === 'queue.fileRefused')?.file).toBe('queue/night/broken.json')
  expect(addedTasks(events).sort()).toEqual(['epsilon-row', 'home-row', 'noted-row', 'pend-row', 'worktree-row'])
  const refusedRows = Object.fromEntries(events.flatMap((event) => event.kind === 'queue.rowRefused' ? [[event.row, String(event.why)]] : []))
  expect(refusedRows['desk-row']).toBe('queue/night/zz-legacy.json#4: foreignTarget: cwd resolves to instance but lock names other-repo')
  // A row the old engine finished is not started again, and the run says so once.
  expect(refusedRows['old-row']).toBe('queue/night/tasks.json#1: old-row has a done record at var/dispatch/done/old-row.json, so this run does not start it again')
  expect(events.filter((event) => event.kind === 'queue.rowRefused' && event.row === 'old-row')).toHaveLength(1)
  expect(startedTasks(await waitFor(child, () => readCalls(fixture), (calls) => startedTasks(calls).length >= 1, 'epsilon to start'))).toEqual(['epsilon-row'])

  // Fixing the file ends its hold and its rows follow.
  await writeFile(join(fixture.queue, 'broken.json'), JSON.stringify([row('fixed-row', fixture.work)]))
  // One loader pass appends the repaired file's rows and then `queue.fileRead`, as two appends; a
  // read of the log between them sees the row without the event, so wait for both.
  const fixed = await waitFor(child, () => readEvents(fixture),
    (seen) => addedTasks(seen).includes('fixed-row') && seen.some((event) => event.kind === 'queue.fileRead' && event.file === 'queue/night/broken.json'),
    'the repaired file to be read')
  expect(fixed.some((event) => event.kind === 'queue.fileRead' && event.file === 'queue/night/broken.json')).toBe(true)
  await stopDaemon(child)
}, 120_000)

it('refuses a row whose agent link names a role and no model, and starts one whose role link names a model', async () => {
  // nothing in Positronic resolves a role to a model at start, so a role link with no
  // model would start on an empty or borrowed model. The loader refuses it before it is ever queued.
  const fixture = await makeFixture()
  current = fixture
  const names = ['role-only-row', 'role-chain-row', 'role-model-row']
  await Promise.all(names.map((name) => mkdir(join(fixture.work, name), { recursive: true })))
  await Promise.all(['tasks.json', 'zz-extra.json', 'aa-bad.json'].map((name) => rm(join(fixture.queue, name))))
  // The refused rows come first, so with no guard one of them takes the only seat.
  await writeFile(join(fixture.queue, 'roles.json'), JSON.stringify([
    row('role-only-row', fixture.work, { agent: { kind: 'claude', role: 'reviewer', effort: 'high' } }),
    row('role-chain-row', fixture.work, {
      agent: [{ kind: 'claude', model: 'claude-sonnet-5-5' }, { kind: 'claude', role: 'reviewer' }],
    }),
    row('role-model-row', fixture.work, { agent: { kind: 'claude', role: 'reviewer', model: 'claude-sonnet-5-5' } }),
  ]))
  const child = spawnDaemon(fixture)

  const calls = await waitFor(child, () => readCalls(fixture), (seen) => startedTasks(seen).length >= 1, 'the role row with a model to start')
  expect(startedTasks(calls)).toEqual(['role-model-row'])

  const events = await readEvents(fixture)
  expect(addedTasks(events)).toEqual(['role-model-row'])
  const refused = events.filter((event) => event.kind === 'queue.rowRefused')
  expect(refused.map((event) => event.row).sort()).toEqual(['role-chain-row', 'role-only-row'])
  expect(String(refused.find((event) => event.row === 'role-only-row')!.why))
    .toBe('queue/night/roles.json#1: agent.role "reviewer" names no model, and nothing resolves a role to a model at start')
  expect(String(refused.find((event) => event.row === 'role-chain-row')!.why))
    .toBe('queue/night/roles.json#2: agent[1].role "reviewer" names no model, and nothing resolves a role to a model at start')
  await stopDaemon(child)
}, 120_000)

const fakeHerdrSource = `
import { appendFile, readFile, writeFile } from 'node:fs/promises'

async function main(): Promise<void> {
const callsPath = process.env['FAKE_HERDR_CALLS']
const panesPath = process.env['FAKE_HERDR_PANES']
if (callsPath === undefined || panesPath === undefined) throw new Error('fake Herdr paths are required')
const argv = process.argv.slice(2)
const args = argv[0] === '--session' ? argv.slice(2) : argv
const [area, action, ...rest] = args
await appendFile(callsPath, JSON.stringify({ command: [area, action].filter(Boolean).join(' '), args }) + '\\n')
if (area === 'workspace' && action === 'create') {
  const labelIndex = rest.indexOf('--label')
  const label = labelIndex < 0 ? 'unknown-task' : rest[labelIndex + 1]
  const pane = 'task-' + label
  const panes = JSON.parse(await readFile(panesPath, 'utf8')) as Array<{ pane_id: string }>
  panes.push({ pane_id: pane })
  await writeFile(panesPath, JSON.stringify(panes))
  process.stdout.write(JSON.stringify({ result: { root_pane: { pane_id: pane }, workspace: { workspace_id: 'workspace-' + label } } }))
} else if (action === 'list' && (area === 'pane' || area === 'workspace' || area === 'agent')) {
  // Each pane sits in its own workspace, labelled and holding an agent for its task, as launched.
  const panes = JSON.parse(await readFile(panesPath, 'utf8')) as Array<{ pane_id: string }>
  const held = panes.map(({ pane_id }) => ({ pane_id, name: pane_id.slice('task-'.length), workspace_id: 'workspace-' + pane_id.slice('task-'.length) }))
  process.stdout.write(JSON.stringify({ result: area === 'pane' ? { panes: held.map(({ pane_id, workspace_id }) => ({ pane_id, workspace_id })) }
    : area === 'agent' ? { agents: held }
    : { workspaces: held.map(({ workspace_id, name }) => ({ workspace_id, label: name })) } }))
} else if (area === 'pane' && action === 'read') {
  process.stdout.write(JSON.stringify({ result: { text: 'ready' } }))
} else if (area === 'agent' && action === 'get') {
  process.stdout.write(JSON.stringify({ result: { agent: { agent_status: 'working' } } }))
} else {
  process.stdout.write('{}')
}
}

void main()
`

it('prompts a replacement pane with the checkpoint and expanded brief after a pane disappears', async () => {
  const fixture = await makeFixture()
  current = fixture
  const checkpoint = join(fixture.work, 'alpha-row', 'state.txt')
  await writeFile(join(fixture.queue, 'zz-extra.json'), '[]')
  await writeFile(join(fixture.queue, 'tasks.json'), JSON.stringify([
    row('alpha-row', fixture.work, {
      budget_minutes: 360, state_file: checkpoint, brief: 'queue/briefs/alpha-row.md',
    }),
  ]))
  const child = spawnDaemon(fixture)
  await waitFor(child, () => readCalls(fixture), (calls) => promptTo(calls, 'alpha-row') !== undefined, 'initial prompt')
  await writeFile(checkpoint, 'step 1 complete')
  await writeFile(join(fixture.scratch, 'panes.json'), JSON.stringify([{ pane_id: 'nova' }]))
  const calls = await waitFor(child, () => readCalls(fixture),
    (seen) => promptTo(seen, 'alpha-row-resume') !== undefined, 'resume prompt')
  const prompt = promptTo(calls, 'alpha-row-resume')
  expect(prompt).toContain(`read "${checkpoint}"`)
  expect(prompt).toContain('Goal: do alpha.')
  expect(prompt).toContain('You are the agent for task alpha-row-resume.')
  expect(startedTasks(calls)).toEqual(['alpha-row', 'alpha-row-resume'])
  await stopDaemon(child)
}, 120_000)

it('holds excess lane and pending rows while starting allowed work', async () => {
  const fixture = current = await makeFixture()
  await Promise.all(['site', 'docs', 'other'].map(project => mkdir(join(fixture.work, project))))
  const answers = ['nova', fixture.folder, 'claude', 'claude', 'night@00:00-23:59']
  const config = await questions(async () => answers.shift()!, fixture.home)
  Object.assign(config.lanes[0]!, { only: ['site', 'docs'], share: { site: 50 } })
  await writeConfig(config)
  await writeFile(join(fixture.queue, 'tasks.json'), JSON.stringify([
    row('alpha-row', fixture.work, { project: 'site', cwd: join(fixture.work, 'site') }),
    row('beta-row', fixture.work, { project: 'site', cwd: join(fixture.work, 'site') }),
    row('stray-row', fixture.work, { project: 'other', cwd: join(fixture.work, 'other') }),
  ]))
  await writeFile(join(fixture.queue, 'zz-extra.json'), JSON.stringify([row('gamma-row', fixture.work, { project: 'docs', cwd: join(fixture.work, 'docs') })]))
  const pending = join(fixture.folder, 'queue', 'pending')
  await mkdir(pending)
  await writeFile(join(pending, 'one.json'), JSON.stringify(row('delta-row', fixture.work, { lane: 'night', project: 'docs', cwd: join(fixture.work, 'docs'), self_work: true })))
  const child = spawnDaemon(fixture)
  await waitFor(child, () => readCalls(fixture), calls => startedTasks(calls).includes('alpha-row'), 'allowed start')
  const events = await readEvents(fixture)
  expect(addedTasks(events)).toEqual(['alpha-row', 'gamma-row'])
  for (const [id, reason] of [['beta-row', '50% row share'], ['stray-row', 'only list'], ['delta-row', '10% row cap']] as const) {
    expect(events.filter(event => event.kind === 'queue.rowRefused' && event.row === id).map(event => event.why)).toEqual([expect.stringContaining(reason)])
  }
  await stopDaemon(child)
}, 60_000)

it.each(['deleted', 'reclassified', 'self-work', 'pending', 'earlier file'])('keeps original admissions for the %s refill', async mode => {
  const fixture = current = await makeFixture()
  const answers = ['nova', fixture.folder, 'claude', 'claude', 'night@00:00-23:59']
  const config = await questions(async () => answers.shift()!, fixture.home)
  Object.assign(config.lanes[0]!, mode === 'self-work' ? { selfWorkCapPct: 50 } : { share: { site: 50 } })
  await writeConfig(config)
  const tasks = join(fixture.queue, 'tasks.json')
  const pending = join(fixture.folder, 'queue', 'pending')
  const refill = join(mode === 'pending' ? pending : fixture.queue, 'a.json')
  const alpha = row('alpha-row', fixture.work, { project: 'site', self_work: mode === 'self-work' })
  const beta = row('beta-row', fixture.work, { project: 'docs', cwd: join(fixture.work, 'beta-repo') })
  const gamma = row('gamma-row', fixture.work, { project: 'site', self_work: mode === 'self-work' })
  await writeFile(join(fixture.queue, 'zz-extra.json'), '[]')
  await writeFile(tasks, JSON.stringify([alpha, beta]))
  const child = spawnDaemon(fixture)
  await waitFor(child, () => readEvents(fixture), events => addedTasks(events).length === 2, 'initial admissions')
  const restart = mode !== 'pending' && mode !== 'earlier file'
  if (restart) {
    await stopDaemon(child)
    await writeFile(tasks, JSON.stringify(mode === 'reclassified' ? [{ ...alpha, project: 'docs' }, beta] : [beta]))
  }
  if (mode === 'pending') await mkdir(pending)
  await writeFile(refill, JSON.stringify([mode === 'pending' ? { ...gamma, lane: 'night' } : gamma]))
  const resumed = restart ? spawnDaemon(fixture) : child
  const events = await waitFor(resumed, () => readEvents(fixture),
    seen => addedTasks(seen).includes('gamma-row') || seen.some(event => event.kind === 'queue.rowRefused' && event.row === 'gamma-row'),
    'refill decision')
  expect.soft(addedTasks(events)).toEqual(['alpha-row', 'beta-row'])
  expect.soft(events.filter(event => event.kind === 'queue.rowRefused' && event.row === 'gamma-row').map(event => event.why))
    .toEqual([expect.stringContaining(mode === 'self-work' ? '50% row cap' : '50% row share')])
  const checked = spawnSync(process.execPath, ['--import', 'tsx',
    fileURLToPath(new URL('../../cli/src/bin.ts', import.meta.url)), 'queue', 'check', refill],
  { encoding: 'utf8', env: { ...process.env, HOME: fixture.home, XDG_STATE_HOME: fixture.state } })
  expect(checked.stdout).toContain('queue.rowRefused gamma-row')
  expect(checked.status).toBe(1)
  await stopDaemon(resumed)
}, 60_000)

it('reconsiders a held self-work row after removing a row with zero project share', async () => {
  const fixture = current = await makeFixture()
  const answers = ['nova', fixture.folder, 'claude', 'claude', 'night@00:00-23:59']
  const config = await questions(async () => answers.shift()!, fixture.home)
  Object.assign(config.lanes[0]!, { share: { site: 0 }, selfWorkCapPct: 50 })
  await writeConfig(config)
  await writeFile(join(fixture.queue, 'zz-extra.json'), '[]')
  await writeFile(join(fixture.queue, 'tasks.json'), JSON.stringify([
    row('alpha-row', fixture.work, { project: 'site', self_work: true }),
    row('beta-row', fixture.work, { project: 'docs', self_work: true, cwd: join(fixture.work, 'beta-repo') }),
    row('delta-row', fixture.work, { project: 'docs' }),
  ]))
  const child = spawnDaemon(fixture)
  const events = await waitFor(child, () => readEvents(fixture), seen => addedTasks(seen).includes('delta-row'), 'admission decisions')
  expect(addedTasks(events)).toEqual(['beta-row', 'delta-row'])
  expect(events).toContainEqual(expect.objectContaining({ kind: 'queue.rowRefused', row: 'alpha-row', why: expect.stringContaining('0% row share') }))
  await stopDaemon(child)
}, 60_000)

it('admits lane and pending rows that fit only together, and the checker agrees', async () => {
  const fixture = current = await makeFixture()
  const answers = ['nova', fixture.folder, 'claude', 'claude', 'night@00:00-23:59']
  const config = await questions(async () => answers.shift()!, fixture.home)
  Object.assign(config.lanes[0]!, { share: { site: 50 }, selfWorkCapPct: 50 })
  await writeConfig(config)
  const tasks = join(fixture.queue, 'tasks.json')
  const pending = join(fixture.folder, 'queue', 'pending')
  const later = join(pending, 'one.json')
  await writeFile(join(fixture.queue, 'zz-extra.json'), '[]')
  await writeFile(tasks, JSON.stringify([
    row('alpha-row', fixture.work, { project: 'site', self_work: true }),
    row('beta-row', fixture.work, { project: 'docs', self_work: true, cwd: join(fixture.work, 'beta-repo') }),
  ]))
  await mkdir(pending)
  await writeFile(later, JSON.stringify(row('gamma-row', fixture.work, { lane: 'night', project: 'site' })))
  const check = (path: string) => spawnSync(process.execPath, ['--import', 'tsx',
    fileURLToPath(new URL('../../cli/src/bin.ts', import.meta.url)), 'queue', 'check', path],
  { encoding: 'utf8', env: { ...process.env, HOME: fixture.home, XDG_STATE_HOME: fixture.state } })
  const checked = check(tasks)
  expect.soft(checked.stdout).toContain('queue.rowRefused alpha-row')
  expect.soft(checked.stdout).not.toContain('beta-row')
  expect.soft(check(later).status).toBe(0)
  const child = spawnDaemon(fixture)
  const events = await waitFor(child, () => readEvents(fixture),
    seen => seen.some(event => event.kind === 'queue.rowRefused' && event.row === 'alpha-row'), 'admission decisions')
  const settled = addedTasks(events).length === 2 ? events
    : await waitFor(child, () => readEvents(fixture), seen => addedTasks(seen).length === 2, 'compatible rows')
  expect(addedTasks(settled)).toEqual(['beta-row', 'gamma-row'])
  await stopDaemon(child)
}, 60_000)
