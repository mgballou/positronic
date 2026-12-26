import { spawn } from 'node:child_process'
import { appendFile, chmod, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { expect, it } from 'vitest'

import { EMPTY_RUN_STATE, absPath, instant, paneId, recapDataFor, ruleId, runId, taskId } from '../../../packages/deciding/src/index.js'
import { addQuestion, answerQuestion } from '../../../packages/runtime/src/questions.js'
import { FileEventLog } from '../../../packages/store/src/file-event-log.js'
import { questions, writeConfig } from '../../cli/src/install-config.js'
import { waitForProgress } from './support/progress-wait.js'
import { boot } from '../src/main.js'
import { seedFor } from '../src/continuation.js'
import type { Decided } from '../../../packages/deciding/src/index.js'

type Fixture = {
  readonly scratch: string
  readonly instanceState: string
  readonly sentinelPath: string
  readonly eventLog: string
  readonly run: string
  readonly task: string
  readonly controlDir: string
  readonly taskFolder: string
  child: ReturnType<typeof spawn>
  readonly config: Awaited<ReturnType<typeof questions>>
}

async function prepareRun(input: {
  readonly folder: string
  readonly state: string
  readonly home: string
  readonly run: string
  readonly task: string
  readonly omitTaskStart: boolean
}): Promise<void> {
  const prepared = await boot(
    ['--config', input.folder, '--lane', 'night', '--run', input.run],
    { ...process.env, HOME: input.home, XDG_STATE_HOME: input.state },
  )
  try {
    await prepared.readInputs()
    if (!input.omitTaskStart) {
      await prepared.log.append({
        at: instant(Date.now()),
        kind: 'task.started',
        task: taskId(input.task),
        pane: paneId(`pane-${input.task}`),
        model: null,
        effort: null,
        origin: { kind: 'core', rule: ruleId('daemon-test-start') },
        causedBy: null,
      })
    }
  } finally {
    await prepared.close()
  }
}

async function stubHerdr(bin: string, successfulLaunch = false): Promise<void> {
  const herdr = join(bin, 'herdr')
  const launch = successfulLaunch
    ? '{"result":{"workspace":{"workspace_id":"workspace-refill"},"root_pane":{"pane_id":"pane-finish-task"}}}'
    : '{"result":{}}'
  await writeFile(herdr, `#!/bin/sh\ncase " $* " in\n  *" workspace create "*) printf '%s\\n' '${launch}' ;;\n  *" pane list "*) printf '%s\\n' '{"result":{"panes":[{"pane_id":"pane-finish-task"}]}}' ;;\n  *" pane read "*) printf '%s\\n' '{"result":{"text":"Working on the assigned task."}}' ;;\n  *" agent get "*) printf '%s\\n' '{"result":{"agent":{"agent_status":"working"}}}' ;;\n  *) printf '%s\\n' '{"result":{}}' ;;\nesac\n`)
  await chmod(herdr, 0o755)
}

async function writePreviousSentinel(instanceState: string, malformed: boolean): Promise<void> {
  const sentinel = malformed ? { task: 'previous-run-task' } : {
    task: 'previous-run-task', finished_at: '2026-10-31T10:00:00.000Z', elapsed_minutes: 1,
    status: 'done', outcome: 'Finished in a previous run.', next: null, produced: [],
  }
  await writeFile(join(instanceState, 'sentinels', 'previous-run-task.json'), JSON.stringify(sentinel))
}

async function writeDecisionsPage(vault: string, page: string): Promise<void> {
  await mkdir(vault, { recursive: true })
  await writeFile(join(vault, 'Decisions.md'), page)
}

async function stallRecapRename(scratch: string, pagePath: string): Promise<string[]> {
  const preload = join(scratch, 'recap-clock.mjs')
  await writeFile(preload, `
import { existsSync, writeFileSync } from 'node:fs'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { setTimeout } from 'node:timers/promises'
const now = Date.now
Date.now = () => now() + (existsSync(${JSON.stringify(join(scratch, 'advance-clock'))}) ? 660_000 : 0)
const rename = fs.rename
fs.rename = async (from, to) => {
  if (to === ${JSON.stringify(pagePath)}) {
    writeFileSync(${JSON.stringify(join(scratch, 'rename-pending'))}, '')
    while (!existsSync(${JSON.stringify(join(scratch, 'release-rename'))})) await setTimeout(25)
    await rename(from, to)
    writeFileSync(${JSON.stringify(join(scratch, 'rename-finished'))}, '')
    return
  }
  return rename(from, to)
}
syncBuiltinESMExports()
`)
  return ['--import', preload]
}

type FixtureOptions = {
  readonly missingOutput?: boolean
  readonly staleCurrentSentinel?: boolean
  readonly omitCurrentSentinel?: boolean
  readonly blockRecapWrite?: boolean
  readonly omitTaskStart?: boolean
  readonly sentinelStatus?: 'done' | 'blocked'
  readonly malformedPreviousSentinel?: boolean
  readonly runName?: string
  readonly omitStop?: boolean
  readonly stallRecap?: 'md' | 'html' | 'json'
  readonly refillLane?: boolean
  readonly omitInitialTask?: boolean
  readonly successfulLaunch?: boolean
  readonly decisionsPage?: string
}

async function makeFixture(options: FixtureOptions = {}): Promise<Fixture> {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-daemon-finish-work-'))
  const home = join(scratch, 'home')
  const state = join(scratch, 'state')
  const folder = join(scratch, 'instance')
  const taskFolder = join(scratch, 'task')
  const bin = join(scratch, 'bin')
  const run = options.runName ?? 'finish-work-run'
  const task = 'finish-task'
  const instanceState = join(state, 'positronic', 'nova')
  const control = join(instanceState, 'control')
  const sentinelPath = join(instanceState, 'sentinels', `${task}.json`)
  const eventLog = join(instanceState, 'runs', run, 'log.jsonl')
  const producedPath = 'deliverable.md'
  const laneTime = (date: Date) => `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
  const refillAt = laneTime(new Date(Date.now() - 60 * 60_000))
  const refillUntil = laneTime(new Date(Date.now() + 3 * 60 * 60_000))
  await Promise.all([
    mkdir(home, { recursive: true }),
    mkdir(folder, { recursive: true }),
    mkdir(taskFolder, { recursive: true }),
    mkdir(bin, { recursive: true }),
    mkdir(control, { recursive: true }),
    mkdir(join(instanceState, 'sentinels'), { recursive: true }),
  ])
  const answers = ['nova', folder, 'codex', '', '']
  const config = await questions(async () => answers.shift()!, home)
  // The run refills until one hour before its cutoff; give this proof three hours of real time.
  config.lanes.push({ name: 'night', at: options.refillLane ? refillAt : '23:00',
    until: options.refillLane ? refillUntil : '08:00', on: true,
    ...(options.refillLane ? { refill: true } : {}) })
  // The page lives in the configured vault, which need not sit inside the instance folder.
  if (options.decisionsPage !== undefined) config.scope = { ...config.scope, vault: join(folder, '..', 'elsewhere-vault') }
  await writeConfig(config)
  if (options.decisionsPage !== undefined) await writeDecisionsPage(config.scope.vault, options.decisionsPage)
  if (options.missingOutput !== true) await writeFile(join(taskFolder, producedPath), 'verified output\n')
  if (!options.refillLane && !options.omitStop) {
    await writeFile(join(control, '000-stop.json'), JSON.stringify({
      kind: 'control', verb: 'stop', runId: run, origin: { kind: 'human', via: 'cli' },
    }))
  }
  if (options.omitInitialTask !== true) {
    await writeFile(join(control, '001-add.json'), JSON.stringify({
      kind: 'add', runId: run, task: { id: task, budget: 1, minutes: 5, lock: null, cwd: taskFolder,
        brief: 'Produce deliverable.md and report it in the sentinel.' }, origin: { kind: 'human', via: 'cli' },
    }))
  }
  await writePreviousSentinel(instanceState, options.malformedPreviousSentinel === true)

  await prepareRun({ folder, state, home, run, task, omitTaskStart: options.omitTaskStart === true || options.omitInitialTask === true })
  if (options.omitCurrentSentinel !== true) {
    await writeFile(sentinelPath, sentinelBody(task, options.sentinelStatus))
    if (options.sentinelStatus === 'blocked') {
      const fresh = new Date(Date.now() + 1_000)
      await utimes(sentinelPath, fresh, fresh)
    }
    if (options.staleCurrentSentinel === true) {
      const old = new Date(Date.now() - 60_000)
      await utimes(sentinelPath, old, old)
    }
  }
  if (options.blockRecapWrite === true) await writeFile(join(instanceState, 'recaps'), 'block recap directory')
  await stubHerdr(bin, options.successfulLaunch === true)

  const preload = options.stallRecap === undefined ? [] : await stallRecapRename(scratch,
    join(instanceState, 'recaps', run + '.' + options.stallRecap))

  // Node runs the daemon itself, so SIGTERM reaches its handler: tsx's CLI wrapper SIGKILLs a child that
  // does not report the signal within 30 ms and exits 143.
  const child = spawn(process.execPath, [
    '--import', 'tsx',
    ...preload,
    fileURLToPath(new URL('../src/bin.ts', import.meta.url)),
    '--config', folder, '--lane', 'night', '--run', run,
  ], { cwd: process.cwd(), env: { ...process.env, HOME: home, XDG_STATE_HOME: state, PATH: `${bin}:${process.env.PATH ?? ''}` }, stdio: 'ignore' })
  return { scratch, instanceState, sentinelPath, eventLog, run, task, controlDir: control, taskFolder, child, config }
}

/** The records in an event log the daemon may still be writing. */
async function readWholeRecords(eventLog: string): Promise<Array<Record<string, unknown>>> {
  const raw = await readFile(eventLog, 'utf8').catch(() => '')
  // The last chunk has no newline yet: it is empty, or a record still being written.
  return raw.split('\n').slice(0, -1).filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>)
}

async function untilEvent(fixture: Fixture, kind: string, timeoutMs = 15_000): Promise<Array<Record<string, unknown>>> {
  return untilMatchingEvent(fixture, event => event['kind'] === kind, timeoutMs)
}

async function untilMatchingEvent(
  fixture: Fixture,
  matches: (event: Record<string, unknown>) => boolean,
  timeoutMs = 15_000,
): Promise<Array<Record<string, unknown>>> {
  void timeoutMs
  const read = () => readWholeRecords(fixture.eventLog)
  return waitForProgress(fixture.child, read, events => events.some(matches), [fixture.eventLog], 'matching event')
}

async function untilAnyEvent(
  fixture: Fixture,
  kinds: readonly string[],
  timeoutMs = 15_000,
): Promise<Array<Record<string, unknown>>> {
  void timeoutMs
  const read = () => readWholeRecords(fixture.eventLog)
  return waitForProgress(fixture.child, read, events => events.some(event => kinds.includes(String(event['kind']))), [fixture.eventLog], 'any requested event')
}

function sentinelBody(task: string, status: 'done' | 'blocked' = 'done'): string {
  return JSON.stringify({
    task,
    finished_at: '2026-11-01T10:00:00.000Z',
    elapsed_minutes: 1,
    status,
    outcome: status === 'done' ? 'Produced the requested file.' : 'Waiting for permission to continue.',
    next: null,
    checks: [{ kind: 'self-check', name: 'inspect the produced file', result: 'passed', evidence: 'Read the produced file.' }],
    produced: [{ kind: 'finding', title: 'Deliverable', path: 'deliverable.md', lead: 'Verified.' }],
  })
}

async function stop(fixture: Fixture, signal: NodeJS.Signals): Promise<void> {
  const exited = new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Daemon did not exit after shutdown')), 5_000)
    fixture.child.once('exit', () => { clearTimeout(timeout); resolve() })
  })
  fixture.child.kill(signal)
  await exited
}

it('reads only whole records while the daemon is still appending to the event log', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-poll-reader-'))
  const eventLog = join(scratch, 'log.jsonl')
  try {
    await writeFile(eventLog, '{"kind":"run.started"}\n{"kind":"recap.pub')
    expect(await readWholeRecords(eventLog)).toEqual([{ kind: 'run.started' }])

    await appendFile(eventLog, 'lishing"}\n')
    expect(await readWholeRecords(eventLog)).toEqual([{ kind: 'run.started' }, { kind: 'recap.publishing' }])
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
})

// The run opened no decisions, so the page is the only source of the count.
it('counts the open decisions on the instance page in the published recap', async () => {
  const fixture = await makeFixture({
    omitCurrentSentinel: true,
    decisionsPage: [
      '# Decisions waiting',
      '',
      '**47 \u00b7 self-improvement \u2014 runs at noon unless you say otherwise**',
      '',
      '**~~45~~ \u00b7 self-improvement \u2014 answered** **Answered.**',
      '',
    ].join('\n'),
  })
  try {
    await new Promise<void>((resolve, reject) => {
      fixture.child.once('spawn', resolve)
      fixture.child.once('error', reject)
    })
    await untilEvent(fixture, 'run.started')
    const ask = (text: string) => addQuestion(fixture.instanceState, fixture.config.scope.vault, { text, recommendation: 'Yes', row: null })
    await answerQuestion(fixture.instanceState, await ask('Closed?'), 'No')
    await chmod(join(fixture.instanceState, 'questions', '48.answer.json'), 0o000)
    expect(await ask('Ship?')).toBe(49)
    await writeFile(fixture.sentinelPath, sentinelBody(fixture.task))
    await untilEvent(fixture, 'recap.published')
    const recap = JSON.parse(await readFile(join(fixture.instanceState, 'recaps', `${fixture.run}.json`), 'utf8')) as {
      counts: { needsHim: number }
      waiting: Array<{ id: number }>
    }
    const base = join(fixture.instanceState, 'recaps', fixture.run)
    const link = pathToFileURL(join(fixture.taskFolder, 'deliverable.md')).href
    const markdown = await readFile(base + '.md', 'utf8')
    expect(markdown).toMatch(/^# 1 finished/)
    expect(markdown).toContain(`[Deliverable](${link})`)
    const html = await readFile(base + '.html', 'utf8')
    expect(html).toContain(`href="${link}"`)
    for (const text of [markdown, html]) {
      expect(text).toContain('Decision 47')
      expect(text).toContain('Decision 49')
      expect(text.split('Produced the requested file.')).toHaveLength(2)
    }
    expect(recap.counts.needsHim).toBe(2)
    expect(recap.waiting).toEqual([{ id: 47 }, { id: 49, text: 'Ship?', recommendation: 'Yes', row: null }])
    expect(recap.waiting).not.toContainEqual({ id: 45 })
  } finally {
    if (fixture.child.exitCode === null) await stop(fixture, 'SIGKILL')
    await rm(fixture.scratch, { recursive: true, force: true })
  }
})

it('checks a completed task sentinel before delivering one recap and replays the same result', async () => {
  const fixture = await makeFixture({ omitCurrentSentinel: true })
  try {
    await new Promise<void>((resolve, reject) => {
      fixture.child.once('spawn', resolve)
      fixture.child.once('error', reject)
    })
    await untilEvent(fixture, 'run.started')
    await writeFile(fixture.sentinelPath, sentinelBody(fixture.task))
    const events = await untilEvent(fixture, 'recap.published')
    const seen = events.find((event) => event['kind'] === 'sentinel.seen')
    const publishingAt = events.findIndex((event) => event['kind'] === 'recap.publishing')
    expect(seen).toMatchObject({ kind: 'sentinel.seen', task: fixture.task, outcome: 'Produced the requested file.' })
    expect(seen?.['seenAt']).toBeGreaterThan(Date.parse('2026-11-01T10:00:00.000Z'))
    expect(events.findIndex((event) => event['kind'] === 'sentinel.seen')).toBeLessThan(publishingAt)
    expect(events.filter((event) => event['kind'] === 'recap.published')).toHaveLength(1)
    expect(events).not.toContainEqual(expect.objectContaining({
      kind: 'fault.raised',
      fault: expect.objectContaining({ kind: 'sentinel-unreadable', task: 'previous-run-task' }),
    }))
    expect(JSON.parse(await readFile(fixture.sentinelPath, 'utf8'))).not.toHaveProperty('seenAt')

    await stop(fixture, 'SIGTERM')
    expect(fixture.child.exitCode).toBe(3)
    const log = await FileEventLog.open(absPath(fixture.instanceState), runId(fixture.run))
    try {
      const replayed = await log.replay(EMPTY_RUN_STATE(seedFor(fixture.config)))
      const replayedAgain = await log.replay(EMPTY_RUN_STATE(seedFor(fixture.config)))
      const recap = JSON.parse(await readFile(join(fixture.instanceState, 'recaps', `${fixture.run}.json`), 'utf8')) as unknown
      expect(replayed.sentinels).toEqual(replayedAgain.sentinels)
      expect(replayed.sentinels).toContainEqual(expect.objectContaining({
        task: taskId(fixture.task), outcome: 'Produced the requested file.',
      }))
      expect(recapDataFor(replayed).ran).toContainEqual(expect.objectContaining({
        task: taskId(fixture.task),
        completion: expect.objectContaining({ kind: 'finished', outcome: 'Produced the requested file.' }),
      }))
      expect(recapDataFor(replayed)).toEqual(recap)
    } finally {
      await log.close()
    }
  } finally {
    if (fixture.child.exitCode === null) await stop(fixture, 'SIGKILL')
    await rm(fixture.scratch, { recursive: true, force: true })
  }
}, 120_000)

it('does not record completion or publish a recap when a declared output is missing', async () => {
  const fixture = await makeFixture({ missingOutput: true, omitCurrentSentinel: true })
  try {
    await new Promise<void>((resolve, reject) => {
      fixture.child.once('spawn', resolve)
      fixture.child.once('error', reject)
    })
    await untilEvent(fixture, 'run.started')
    await writeFile(fixture.sentinelPath, sentinelBody(fixture.task))
    const events = await untilEvent(fixture, 'fault.raised')
    expect(events).toContainEqual(expect.objectContaining({
      kind: 'fault.raised',
      fault: expect.objectContaining({ kind: 'sentinel-unreadable', task: fixture.task }),
    }))
    expect(events.some((event) => event['kind'] === 'sentinel.seen')).toBe(false)
    expect(events.some((event) => event['kind'] === 'recap.published')).toBe(false)
  } finally {
    if (fixture.child.exitCode === null) await stop(fixture, 'SIGKILL')
    await rm(fixture.scratch, { recursive: true, force: true })
  }
}, 120_000)

it('does not accept a fresh sentinel for a task this run never started', async () => {
  const fixture = await makeFixture({ omitTaskStart: true })
  try {
    await new Promise<void>((resolve, reject) => {
      fixture.child.once('spawn', resolve)
      fixture.child.once('error', reject)
    })
    await untilMatchingEvent(fixture, event => event['kind'] === 'phase.entered' && event['phase'] === 'reporting')
    const events = await readWholeRecords(fixture.eventLog)
    expect(events.some((event) => event['kind'] === 'sentinel.seen')).toBe(false)
  } finally {
    if (fixture.child.exitCode === null) await stop(fixture, 'SIGKILL')
    await rm(fixture.scratch, { recursive: true, force: true })
  }
}, 120_000)

it('keeps a blocked sentinel from completing the task', async () => {
  const fixture = await makeFixture({ sentinelStatus: 'blocked' })
  try {
    await new Promise<void>((resolve, reject) => {
      fixture.child.once('spawn', resolve)
      fixture.child.once('error', reject)
    })
    const events = await untilAnyEvent(fixture, ['sentinel.seen', 'fault.raised'], 15_000)
    expect(events).toContainEqual(expect.objectContaining({
      kind: 'fault.raised',
      fault: expect.objectContaining({ kind: 'agent-blocked', agent: fixture.task }),
    }))
    expect(events.some((event) => event['kind'] === 'sentinel.seen')).toBe(false)
    expect(events.some((event) => event['kind'] === 'recap.published')).toBe(false)
  } finally {
    if (fixture.child.exitCode === null) await stop(fixture, 'SIGKILL')
    await rm(fixture.scratch, { recursive: true, force: true })
  }
}, 120_000)

it('ignores a malformed sentinel that belongs to another task', async () => {
  const fixture = await makeFixture({ omitCurrentSentinel: true, malformedPreviousSentinel: true })
  try {
    await new Promise<void>((resolve, reject) => {
      fixture.child.once('spawn', resolve)
      fixture.child.once('error', reject)
    })
    const events = await untilEvent(fixture, 'run.started')
    expect(events).not.toContainEqual(expect.objectContaining({
      kind: 'fault.raised',
      fault: expect.objectContaining({ kind: 'sentinel-unreadable', task: 'previous-run-task' }),
    }))
  } finally {
    if (fixture.child.exitCode === null) await stop(fixture, 'SIGKILL')
    await rm(fixture.scratch, { recursive: true, force: true })
  }
}, 120_000)

it('ignores an older sentinel when a later run reuses its task id', async () => {
  const fixture = await makeFixture({ staleCurrentSentinel: true })
  try {
    await new Promise<void>((resolve, reject) => {
      fixture.child.once('spawn', resolve)
      fixture.child.once('error', reject)
    })
    await untilMatchingEvent(fixture, event => event['kind'] === 'phase.entered' && event['phase'] === 'reporting')
    const events = await readWholeRecords(fixture.eventLog)
    expect(events.some((event) => event['kind'] === 'sentinel.seen' && event['task'] === fixture.task)).toBe(false)
  } finally {
    if (fixture.child.exitCode === null) await stop(fixture, 'SIGKILL')
    await rm(fixture.scratch, { recursive: true, force: true })
  }
}, 120_000)

it('retries a local recap after its first write fails with publishing logged but no receipt', async () => {
  const fixture = await makeFixture({ blockRecapWrite: true })
  try {
    await new Promise<void>((resolve, reject) => {
      fixture.child.once('spawn', resolve)
      fixture.child.once('error', reject)
    })
    const firstEvents = await untilMatchingEvent(fixture, event =>
      event['kind'] === 'daemon.fault_observed' && event['operation'] === 'recap publication')
    expect(firstEvents.some((event) => event['kind'] === 'recap.publishing')).toBe(true)
    expect(firstEvents.some((event) => event['kind'] === 'recap.published')).toBe(false)
    const failedEvents = await untilEvent(fixture, 'daemon.fault_observed')
    expect(failedEvents).toContainEqual(expect.objectContaining({
      kind: 'daemon.fault_observed', operation: 'recap publication',
    }))
    await rm(join(fixture.instanceState, 'recaps'))
    const events = await untilEvent(fixture, 'recap.published')
    expect(events.filter((event) => event['kind'] === 'run.claimed')).toHaveLength(1)
    expect(events.filter((event) => event['kind'] === 'recap.publishing')).toHaveLength(2)
    expect(events.filter((event) => event['kind'] === 'recap.published')).toHaveLength(1)
    expect(await readFile(join(fixture.instanceState, 'recaps', `${fixture.run}.json`), 'utf8')).toContain('finish-task')
    expect(fixture.child.exitCode).toBeNull()
  } finally {
    if (fixture.child.exitCode === null) await stop(fixture, 'SIGKILL')
    await rm(fixture.scratch, { recursive: true, force: true })
  }
}, 120_000)

it('backs recap writes off exponentially during a 120 second blocked write window', async () => {
  const fixture = await makeFixture({ blockRecapWrite: true })
  try {
    await new Promise<void>((resolve, reject) => {
      fixture.child.once('spawn', resolve)
      fixture.child.once('error', reject)
    })
    const deadline = Date.now() + 120_000
    let events: Array<Record<string, unknown>> = []
    while (Date.now() < deadline) {
      events = await readWholeRecords(fixture.eventLog)
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    expect(events.filter((event) => event['kind'] === 'recap.publishing')).toHaveLength(4)
    expect(events.filter((event) => event['kind'] === 'daemon.fault_observed' && event['operation'] === 'recap publication')).toHaveLength(4)
    expect(events.some((event) => event['kind'] === 'recap.published')).toBe(false)
  } finally {
    if (fixture.child.exitCode === null) await stop(fixture, 'SIGKILL')
    await rm(fixture.scratch, { recursive: true, force: true })
  }
}, 135_000)

it('caps recap retry gaps at 60 seconds under a booted daemon fake clock', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-recap-fake-clock-'))
  const home = join(scratch, 'home')
  const state = join(scratch, 'state')
  const folder = join(scratch, 'instance')
  await Promise.all([mkdir(home), mkdir(state), mkdir(folder)])
  const answers = ['nova', folder, 'codex', '', '']
  const config = await questions(async () => answers.shift()!, home)
  config.lanes.push({ name: 'night', at: '23:00', until: '08:00', on: true })
  await writeConfig(config)
  const instanceState = join(state, 'positronic', 'nova')
  await mkdir(instanceState, { recursive: true })
  await writeFile(join(instanceState, 'recaps'), 'block recap writes')
  const base = Date.now()
  let now = base
  const session = await boot(['--config', folder, '--lane', 'night', '--run', 'recap-fake-clock-run'],
    { ...process.env, HOME: home, XDG_STATE_HOME: state }, { now: () => now })
  try {
    await session.readInputs()
    const publish: Decided = { phase: 'dispatching', events: [], commands: [{ kind: 'publish', recap: 'night' }] }
    for (let elapsed = 0; elapsed <= 260_000; elapsed += 1_000) {
      now = base + elapsed
      await session.dispatch(publish)
      if ((await session.log.events()).at(-1)?.kind === 'recap.failed') await session.dispatch(publish)
    }
    const attempts = (await session.log.events()).filter((event) => event.kind === 'recap.publishing')
      .map((event) => Number(event.at))
    const gaps = attempts.slice(1).map((at, index) => at - attempts[index]!)
    expect(Math.max(...gaps)).toBe(60_000)
    expect(attempts.length).toBeGreaterThan(6)
    expect(attempts.at(-1)!).toBeGreaterThanOrEqual(base + 180_000)
  } finally {
    await session.close()
    await rm(scratch, { recursive: true, force: true })
  }
})

it('decider publish command retries a terminal recap after the blocked write clears', async () => {
  const fixture = await makeFixture({ blockRecapWrite: true })
  try {
    await new Promise<void>((resolve, reject) => {
      fixture.child.once('spawn', resolve)
      fixture.child.once('error', reject)
    })
    const terminal = await untilEvent(fixture, 'recap.failed', 90_000)
    expect(terminal.filter((event) => event['kind'] === 'recap.publishing')).toHaveLength(3)
    expect(terminal.filter((event) => event['kind'] === 'recap.failed')).toHaveLength(1)

    await rm(join(fixture.instanceState, 'recaps'))
    const recovered = await untilEvent(fixture, 'recap.published', 70_000)
    expect(recovered.filter((event) => event['kind'] === 'recap.publishing').length).toBeGreaterThan(3)
    expect(recovered.filter((event) => event['kind'] === 'recap.published')).toHaveLength(1)
    const log = await FileEventLog.open(absPath(fixture.instanceState), runId(fixture.run))
    try {
      expect((await log.replay(EMPTY_RUN_STATE(seedFor(fixture.config)))).fault).toBeNull()
    } finally {
      await log.close()
    }
  } finally {
    if (fixture.child.exitCode === null) await stop(fixture, 'SIGKILL')
    await rm(fixture.scratch, { recursive: true, force: true })
  }
}, 170_000)

it('boots a refill lane through the daemon entry point and dispatches new work', async () => {
  const fixture = await makeFixture({ refillLane: true, omitCurrentSentinel: true,
    omitInitialTask: true, successfulLaunch: true, runName: 'night' })
  try {
    await new Promise<void>((resolve, reject) => {
      fixture.child.once('spawn', resolve)
      fixture.child.once('error', reject)
    })
    const untilPhases = async (predicate: (phases: string[], events: Array<Record<string, unknown>>) => boolean) => {
      const read = () => readWholeRecords(fixture.eventLog)
      return waitForProgress(fixture.child, read, events => predicate(
        events.filter(event => event['kind'] === 'phase.entered').map(event => String(event['phase'])), events,
      ), [fixture.eventLog], 'daemon phases').then(events => ({
        events,
        phases: events.filter(event => event['kind'] === 'phase.entered').map(event => String(event['phase'])),
      }))
    }
    await untilPhases((phases) => phases.includes('feed-queue'))
    await writeFile(join(fixture.controlDir, '001-add-refill.json'), JSON.stringify({
      kind: 'add', runId: fixture.run, task: {
        id: 'refill-task', budget: 1, minutes: 5, lock: null, cwd: fixture.taskFolder,
        brief: 'Complete the refilled task and report it.',
      }, origin: { kind: 'human', via: 'cli' },
    }))

    const started = await untilEvent(fixture, 'task.started')
    expect(started).toContainEqual(expect.objectContaining({ kind: 'task.started', task: 'refill-task' }))
    expect(started.find((event) => event['kind'] === 'run.started')?.['deadline']).toEqual(expect.any(Number))
  } finally {
    if (fixture.child.exitCode === null) await stop(fixture, 'SIGKILL')
    await rm(fixture.scratch, { recursive: true, force: true })
  }
}, 200_000)

it.each([['html', 'md', 'html'], ['md', 'html', 'markdown']] as const)(
  'publishes the receipt and the other page when the %s path is blocked', async (blocked, other, operation) => {
    const fixture = await makeFixture({ omitCurrentSentinel: true })
    try {
      const base = join(fixture.instanceState, 'recaps', fixture.run)
      await mkdir(base + '.' + blocked, { recursive: true })
      await untilEvent(fixture, 'run.started')
      await writeFile(fixture.sentinelPath, sentinelBody(fixture.task))
      const events = await untilEvent(fixture, 'recap.published')
      expect(events).toContainEqual(expect.objectContaining({ kind: 'daemon.fault_observed', operation: `recap ${operation}` }))
      expect(await readFile(base + '.' + other, 'utf8')).toContain('finish-task')
    } finally {
      if (fixture.child.exitCode === null) await stop(fixture, 'SIGKILL')
      await rm(fixture.scratch, { recursive: true, force: true })
    }
  },
)

it('publishes both pages for an empty lane without a stop request', async () => {
  const fixture = await makeFixture({ omitInitialTask: true, omitCurrentSentinel: true, omitStop: true })
  try {
    const events = await untilAnyEvent(fixture, ['recap.published', 'run.ended'])
    expect(events.map(event => event['kind'])).toContain('recap.published')
    for (const extension of ['md', 'html']) {
      expect(await readFile(join(fixture.instanceState, 'recaps', `${fixture.run}.${extension}`), 'utf8')).toContain('0 finished')
    }
  } finally {
    if (fixture.child.exitCode === null) await stop(fixture, 'SIGKILL')
    await rm(fixture.scratch, { recursive: true, force: true })
  }
}, 30_000)

it.each(['md', 'html', 'json'] as const)('ends on deadline while a %s rename is still stalled', async (extension) => {
  const fixture = await makeFixture({ omitCurrentSentinel: true, stallRecap: extension })
  const marker = (name: string) => join(fixture.scratch, name)
  const waitForMarker = (name: string) => waitForProgress(fixture.child,
    () => readFile(marker(name), 'utf8').then(() => true, () => false), Boolean, [fixture.eventLog], name, 8_000)
  try {
    await untilEvent(fixture, 'run.started')
    await writeFile(fixture.sentinelPath, sentinelBody(fixture.task))
    await waitForMarker('rename-pending')
    await writeFile(marker('advance-clock'), '')
    const events = await waitForProgress(fixture.child, () => readWholeRecords(fixture.eventLog),
      rows => ['recap.undelivered', 'run.ended'].every(kind => rows.some(event => event['kind'] === kind)),
      [fixture.eventLog], 'recap.undelivered and run.ended', 8_000)
    // The pages follow the JSON, so a stalled JSON write leaves neither.
    if (extension !== 'json') {
      const other = extension === 'md' ? 'html' : 'md'
      expect(await readFile(join(fixture.instanceState, 'recaps', `${fixture.run}.${other}`), 'utf8')).toContain('finish-task')
    }
    expect(events.map(event => event['kind'])).toContain('recap.undelivered')
    expect(events.map(event => event['kind'])).not.toContain('recap.published')
    await writeFile(marker('release-rename'), '')
    await waitForMarker('rename-finished')
    await stop(fixture, 'SIGTERM')
    expect((await readWholeRecords(fixture.eventLog)).map(event => event['kind'])).not.toContain('recap.published')
  } finally {
    if (fixture.child.exitCode === null) await stop(fixture, 'SIGKILL')
    await rm(fixture.scratch, { recursive: true, force: true })
  }
}, 30_000)
