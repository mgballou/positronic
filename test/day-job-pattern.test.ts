import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { renderBudgets } from '../apps/cli/src/budgets.js'
import { questions, writeConfig, type InstallConfig } from '../apps/cli/src/install-config.js'
import { readSentinels, siblingFinished, taskFrom } from '../apps/daemon/src/inputs.js'
import { herdrChatReportBack } from '../apps/daemon/src/report-back.js'
import { healthy, row, simulation } from '../apps/daemon/test/fixtures/weekly.js'
import { absPath, EMPTY_RUN_STATE, eventId, instant, paneId, runId, taskId } from '../packages/deciding/src/index.js'
import type { Event } from '../packages/deciding/src/event.js'
import { costPerPoint, mins, percent, zone } from '../packages/deciding/src/primitives.js'
import { recapDataFor } from '../packages/deciding/src/recap.js'
import { checkProducedOutput } from '../packages/records/src/produced.js'
import type { WorkRecord } from '../packages/records/src/schema.js'
import { repository } from '../packages/runtime/src/repository.js'
import {
  admitWorkRecord,
  chatAddress,
  deliverReportBack,
  emptyChatInbox,
  endChatTurn,
  enqueueChatMessage,
  integrationLanePool,
  laneQueueRepository,
  readScopedText,
  scopedPath,
} from '../packages/runtime/src/index.js'
import { FileEventLog } from '../packages/store/src/file-event-log.js'
import { hasSupportedMemex, memex } from '../apps/cli/test/memex-fixture.js'
import { dayJob } from './fixtures/day-job/day.js'

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

const seed = () => EMPTY_RUN_STATE({
  zone: zone('America/New_York'),
  rate: costPerPoint(0.4),
  ceiling: percent(85),
  deadline: null,
  concurrency: 1,
  idleSpan: mins(20),
  refill: false,
  recapWait: mins(1),
})

const workPath = (root: string, id: string) => join(root, 'var', 'work', `${id}.json`)

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'positronic-day-job-'))
  roots.push(root)
  return root
}

async function persistDay(root: string): Promise<WorkRecord[]> {
  await mkdir(join(root, 'var', 'work'), { recursive: true })
  const queuePath = join(root, 'var', 'queue.json')
  const queueStore = laneQueueRepository(dayJob.lanes)
  await expect(queueStore.create(queuePath, dayJob.queue)).resolves.toBe(true)
  await expect(queueStore.read(queuePath)).resolves.toEqual(dayJob.queue)

  const workStore = repository('workRecord')
  const persisted: WorkRecord[] = []
  for (const record of dayJob.work) {
    const path = workPath(root, record.id)
    await expect(workStore.create(path, record)).resolves.toBe(true)
    const saved = await workStore.read(path)
    expect(saved).toEqual(record)
    if (saved === null) throw new Error(`work record ${record.id} was not persisted`)
    persisted.push(saved)
  }
  return persisted
}

function admitDayWork(work: readonly WorkRecord[]) {
  // D24: the day's share is the month's whole over its working days.
  const budgetDollars = dayJob.credit.plan.wholeDollars / dayJob.credit.plan.workingDays
  let pool = integrationLanePool('day-job', budgetDollars)
  for (const record of work.slice(0, 2)) {
    const admission = admitWorkRecord(pool, record)
    expect(admission.kind).toBe('admitted')
    if (admission.kind !== 'admitted') throw new Error('record should be admitted')
    pool = admission.pool
  }
  expect(pool.records.map((record) => record.id)).toEqual(['dj-412-intake', 'dj-412'])
  expect(pool.records.map((record) => record.origin)).toEqual(['chat', 'handoff'])
  expect(pool.records.reduce((spent, record) => spent + (record.cost.dollars ?? 0), 0)).toBe(4)

  const waiting = work[2]
  if (waiting === undefined) throw new Error('fixture must include the queued review follow-up')
  expect(waiting.state).toBe('queued')
  expect(admitWorkRecord(pool, waiting)).toMatchObject({
    kind: 'refused',
    reason: 'over-budget',
    spentDollars: 4,
  })
  return { pool, budgetDollars }
}

async function assertReportBackDelivery(): Promise<void> {
  let currentChatPane = 'chat-before-rename'
  const delivered: Array<{ pane: string; body: string }> = []
  const inboxAddress = chatAddress('work-desk')
  expect(inboxAddress).toEqual(dayJob.reportBacks[0]?.address)

  currentChatPane = 'chat-after-rename'
  for (const reportBack of dayJob.reportBacks) {
    await expect(
      deliverReportBack(reportBack.address, {
        resolve: (role, instance) => role === 'chat' && instance === 'work-desk'
          ? currentChatPane
          : null,
      }, (pane) => delivered.push({ pane, body: reportBack.body })),
    ).resolves.toBe(true)
  }
  expect(delivered).toEqual([
    { pane: 'chat-after-rename', body: dayJob.reportBacks[0]?.body },
    { pane: 'chat-after-rename', body: dayJob.reportBacks[1]?.body },
  ])
}

function assertChatBuffering(budgetDollars: number, pool: ReturnType<typeof integrationLanePool>): void {
  const report = dayJob.reportBacks[0]
  const followUp = dayJob.reportBacks[1]
  if (report === undefined || followUp === undefined) throw new Error('fixture needs both report-backs')

  const target = chatAddress('work-desk')
  let inbox = emptyChatInbox()
  inbox = enqueueChatMessage(inbox, { target: report.address, body: report.body }, true).inbox
  const spent = pool.records.reduce((total, record) => total + (record.cost.dollars ?? 0), 0)
  inbox = enqueueChatMessage(inbox, {
    target,
    body: `Day-job lane: ${budgetDollars - spent} of ${budgetDollars} dollars left in today's share.`,
  }, true).inbox
  expect(inbox.pending.map((message) => message.body)).toEqual([
    report.body,
    "Day-job lane: 1 of 5 dollars left in today's share.",
  ])

  const afterPersonTurn = endChatTurn(inbox)
  expect(afterPersonTurn.delivered.map((message) => message.body)).toEqual([
    report.body,
    "Day-job lane: 1 of 5 dollars left in today's share.",
  ])
  const afterTurn = enqueueChatMessage(afterPersonTurn.inbox, {
    target: followUp.address,
    body: followUp.body,
  }, false)
  expect(afterTurn.delivered.map((message) => message.body)).toEqual([followUp.body])
  expect(afterTurn.inbox.pending).toEqual([])
}

/** Every file under `dir`, as paths relative to it. */
async function filesUnder(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true })
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)))
    .sort()
}

async function writeResult(repo: string): Promise<void> {
  for (const [path, text] of Object.entries(dayJob.result)) {
    await mkdir(dirname(join(repo, path)), { recursive: true })
    await writeFile(join(repo, path), text)
  }
}

/** The ticket as one thread: its turns in D30 order, and a review stop that claims nothing it has not done. */
function assertTicketThread() {
  const { handoffs, sentinel, ticket } = dayJob
  const reviewStop = handoffs.at(-1)
  const followUp = dayJob.work[2]
  if (reviewStop === undefined || followUp === undefined) throw new Error('fixture needs the review stop and its follow-up')
  expect(reviewStop.reply, 'a review stop cannot claim comments its waiting follow-up has not answered')
    .not.toMatch(/addressed/i)
  expect(Date.parse(followUp.createdAt), 'the follow-up starts from the review stop, not before it')
    .toBeGreaterThanOrEqual(Date.parse(reviewStop.at))
  expect(followUp.id).toBe(`${sentinel.task}-review`)

  // One identifiable ticket threads the queue row, every handoff turn, the report-backs and the sentinel.
  expect(dayJob.queue.rows[0]).toMatchObject({ id: sentinel.task, brief: `tickets/${ticket.key}.md` })
  expect(new Set(handoffs.map((handoff) => [handoff.task, handoff.job, handoff.pane].join(' '))).size).toBe(1)
  expect(handoffs[0]?.task).toBe(ticket.key)
  expect(dayJob.reportBacks.every((reportBack) => reportBack.body.includes(ticket.key))).toBe(true)

  // D30: spec, his feedback, build, self-review and PR, then the review comments.
  expect(handoffs.map((handoff) => handoff.state)).toEqual([
    'spec-started',
    'stopped-after-spec',
    'resumed-with-feedback',
    'pr-opened',
    'stopped-after-review-comments',
  ])
  const times = handoffs.map((handoff) => Date.parse(handoff.at))
  expect(times).toEqual([...times].sort((a, b) => a - b))
  expect(new Set(times).size).toBe(times.length)
  expect(Date.parse(ticket.pastedAt)).toBeLessThan(times[0] ?? 0)
  return { reviewStop, followUp }
}

/** The ticket's work record runs to its sentinel; the refused follow-up keeps waiting. */
async function assertTicketLifecycle(root: string, reviewStop: (typeof dayJob.handoffs)[number], followUp: WorkRecord): Promise<void> {
  const { handoffs, sentinel } = dayJob

  // The ticket's own work record moves queued -> working -> done and ends on its sentinel.
  const work = await persistDay(root)
  const { pool } = admitDayWork(work)
  const workStore = repository('workRecord')
  const ticketPath = workPath(root, sentinel.task)
  for (const snapshot of dayJob.ticketLifecycle) {
    expect(snapshot.id).toBe(sentinel.task)
    await workStore.write(ticketPath, snapshot)
    await expect(workStore.read(ticketPath)).resolves.toEqual(snapshot)
  }
  expect(dayJob.ticketLifecycle.map((snapshot) => snapshot.state)).toEqual(['queued', 'working', 'done'])
  const finished = await workStore.read(ticketPath)
  expect(finished).toMatchObject({
    state: 'done',
    sentinel: sentinel.task,
    startedAt: handoffs[0]?.at,
    finishedAt: reviewStop.at,
  })
  expect(sentinel.finished_at).toBe(reviewStop.at)

  // The refused follow-up keeps waiting: never admitted, never finished, named in `next`.
  await expect(workStore.read(workPath(root, followUp.id))).resolves.toMatchObject({
    state: 'queued',
    sentinel: null,
  })
  expect(pool.records.map((record) => record.id)).not.toContain(followUp.id)
  expect(sentinel.next).toContain(followUp.id)
}

/** The durable result is the spec and the PR, read from disk rather than from a list. */
async function assertDurableResult(root: string): Promise<void> {
  const { sentinel, ticket } = dayJob
  const repo = join(root, 'repo')
  await writeResult(repo)
  expect(checkProducedOutput(await filesUnder(repo), sentinel)).toEqual([])
  expect(sentinel.produced.find((item) => item.kind === 'report')).toMatchObject({ url: ticket.pr })

  const event = {
    id: eventId(`sentinel-${sentinel.task}`),
    at: instant(Date.parse(sentinel.finished_at)),
    kind: 'sentinel.seen',
    task: taskId(sentinel.task),
    seenAt: instant(Date.parse(sentinel.finished_at)),
    outcome: sentinel.outcome,
    next: sentinel.next,
    produced: sentinel.produced,
  } satisfies Event
  const run = runId('2026-10-15-day-job')
  const log = await FileEventLog.open(absPath(root), run)
  await log.append(event)
  await log.close()

  const restartedLog = await FileEventLog.open(absPath(root), run)
  const replayed = await restartedLog.replay(seed())
  await restartedLog.close()
  expect(replayed.sentinels.map((seen) => [seen.task, seen.next])).toEqual([[sentinel.task, sentinel.next]])
  expect(recapDataFor(replayed).artifactLinks?.map((link) => [link.kind, link.path, link.href])).toEqual([
    ['finding', 'specs/DJ-412.md', 'specs/DJ-412.md'],
    ['report', 'out/DJ-412-pr.md', ticket.pr],
  ])
  expect(await filesUnder(repo)).toEqual(['out/DJ-412-pr.md', 'specs/DJ-412.md'])
}

/** Shorthand notes go to the vault, recall supplies the prior requirement, and the spec carries both. */
async function assertRecalledSpec(root: string): Promise<void> {
  expect(dayJob, 'the day needs shorthand notes and a prior requirement as intake').toHaveProperty('intake')
  const { intake, result } = dayJob
  const scope = { repos: join(root, 'repo'), recall: join(root, 'recall'), vault: join(root, 'vault') }
  const priorPath = join(scope.recall, intake.prior.path)
  expect(Date.parse(intake.prior.capturedAt)).toBeLessThan(Date.parse(intake.notes.pastedAt))
  await mkdir(dirname(priorPath), { recursive: true })
  await writeFile(priorPath, intake.prior.text)

  const notesPath = await scopedPath(scope, 'vault', join(scope.vault, intake.notes.path))
  await mkdir(dirname(notesPath), { recursive: true })
  await writeFile(notesPath, intake.notes.text)

  await expect(readScopedText(scope, 'recall', priorPath)).resolves.toBe(intake.prior.text)
  await expect(readScopedText(scope, 'recall', join(root, 'other-instance', 'recall', intake.prior.path)))
    .rejects.toThrow(/outside scope\.recall/)

  // The recalled rule shapes the spec; the shorthand notes alone do not carry it.
  const spec = result['specs/DJ-412.md']
  expect(intake.prior.text).toContain(intake.prior.rule)
  expect(intake.notes.text).not.toContain(intake.prior.rule)
  expect(spec).toContain(intake.prior.rule)
  expect(spec).toContain(`vault ${intake.notes.path}`)
  expect(spec).toContain(`recall ${intake.prior.path}`)

  await writeResult(scope.repos)
  await expect(readScopedText(scope, 'repos', join(scope.repos, 'specs/DJ-412.md'))).resolves.toBe(spec)
  await expect(readScopedText(scope, 'vault', notesPath)).resolves.toBe(intake.notes.text)
}

/** D24-D25: the month-end question, and the part, whole and timeline it needs, read and dated. */
async function assertMonthEndEvidence(root: string): Promise<void> {
  expect(dayJob, 'the day needs the month-end credit question and dated readings').toHaveProperty('credit')
  const { ask, plan, readings } = dayJob.credit
  expect(ask.prompt).toBe('Are we trending to have enough credits to reach the end of the month?')

  const store = repository('reading')
  for (const [index, reading] of readings.entries()) {
    const path = join(root, 'var', 'readings', `day-job-${index}.json`)
    await mkdir(dirname(path), { recursive: true })
    await expect(store.create(path, reading)).resolves.toBe(true)
    await expect(store.read(path)).resolves.toEqual(reading)
  }

  for (const reading of readings) {
    expect(reading).toMatchObject({ unit: 'dollars', window: 'month', resetAt: plan.resetAt, unavailableReason: null })
    expect((reading.used ?? Number.NaN) + (reading.remaining ?? Number.NaN)).toBe(plan.wholeDollars)
  }
  const readAt = readings.map((reading) => Date.parse(reading.readAt))
  expect(readAt).toEqual([...readAt].sort((a, b) => a - b))
  expect(new Set(readAt).size).toBe(readAt.length)
  expect(readAt.at(-1)).toBeLessThanOrEqual(Date.parse(ask.askedAt))
  expect(Date.parse(ask.askedAt)).toBeLessThan(Date.parse(plan.resetAt))
  const used = readings.map((reading) => reading.used ?? Number.NaN)
  expect(used).toEqual([...used].sort((a, b) => a - b))

  // The recorded ask stays as it was asked; the lane budget forecast answers it below.
  expect(ask).toMatchObject({ status: 'open', answer: null, answeredAt: null })
}

/** A lane with a month's budget, and the dated readings of the part of it used so far. */
function monthLane(name: string, readings: readonly { readonly readAt: string; readonly used: number }[]) {
  const { plan } = dayJob.credit
  const startsAt = Date.parse('2026-10-01T00:00:00-04:00')
  const endsAt = Date.parse(plan.resetAt)
  return {
    name, harness: 'cursor' as const, modelFamilies: [],
    budget: {
      billingKind: 'credits' as const, amount: plan.wholeDollars, unit: 'USD',
      period: { startsAt, endsAt }, resetRule: { previousResetAt: startsAt, nextResetAt: endsAt },
      maxReadingAgeMs: 86_400_000,
      readings: readings.map((reading) => ({ at: Date.parse(reading.readAt), amount: reading.used, unit: 'USD', source: 'measured' as const })),
    },
  }
}

describe('the recorded day-job pattern', () => {
  it('replays admission, two handoff stops, chat, and report-backs', async () => {
    const root = await tempRoot()
    expect(dayJob.lanes.map((lane) => [lane.name, lane.on])).toEqual([['day-job', false]])

    const work = await persistDay(root)
    const { pool, budgetDollars } = admitDayWork(work)
    expect(dayJob.handoffs.filter((handoff) => handoff.state.startsWith('stopped-')).map((handoff) => handoff.state))
      .toEqual(['stopped-after-spec', 'stopped-after-review-comments'])
    expect(dayJob.work.filter((record) => record.origin === 'handoff').every((record) => record.harness === 'cursor')).toBe(true)
    await assertReportBackDelivery()
    assertChatBuffering(budgetDollars, pool)
  })

  it('carries one pasted ticket through spec, feedback, build, PR and the review stop to its durable result', async () => {
    const root = await tempRoot()
    const { reviewStop, followUp } = assertTicketThread()
    await assertTicketLifecycle(root, reviewStop, followUp)
    await assertDurableResult(root)
  })

  it('files shorthand notes and recalls the prior requirement the spec cites, both still readable afterward', async () => {
    await assertRecalledSpec(await tempRoot())
  })

  it('asks the month-end credit question with dated readings of the lane\'s part, whole and timeline', async () => {
    await assertMonthEndEvidence(await tempRoot())
  })

  it('answers the month-end question yes, no or maybe from the dated readings of each integration lane', () => {
    const { ask, readings } = dayJob.credit
    const slower = readings.map((reading) => ({ readAt: reading.readAt, used: reading.used / 2 }))
    const config = { name: 'nova', integrations: [monthLane('day-job', readings), monthLane('slower', slower), monthLane('unread', [])] }

    // What `positronic budgets` prints, at the moment the question was asked.
    const answers = renderBudgets(config as InstallConfig, Date.parse(ask.askedAt)).trimEnd().split('\n')

    const month = '14 of 31 days, resets 2026-11-01 04:00 UTC'
    expect(answers).toEqual([
      `day-job  $52.00 of $100.00  ${month}  no  pool not read`,
      `slower  $26.00 of $100.00  ${month}  yes  pool not read`,
      `unread  unknown of $100.00  ${month}  maybe  pool not read  — No usage reading exists for the active reset period.`,
    ])
  })

  it.skipIf(!hasSupportedMemex)('recalls the prior requirement from a real index when shorthand contains typos', async () => {
    const { intake } = dayJob
    const home = await tempRoot()
    const answers = ['nova', join(home, 'instance'), 'codex', '', '']
    const instance = await questions(async () => answers.shift()!, home)
    const { recall } = instance.scope
    const claude = join(home, 'claude')
    const project = join(claude, 'day-job')
    await mkdir(instance.folder, { recursive: true })
    await mkdir(project, { recursive: true })

    // Common-word hits fill the entire result window before typo recovery.
    const records = [intake.prior.rule, ...Array.from({ length: 30 }, (_, i) => `Dates dates dates for meeting ${i}.`)]
    const transcript = records.map((content, i) => JSON.stringify({
      type: 'user', uuid: `recall-${i}`, sessionId: 'day-job-recall',
      timestamp: intake.prior.capturedAt, cwd: instance.folder, message: { role: 'user', content },
    })).join('\n')
    await writeFile(join(project, 'requirements.jsonl'), `${transcript}\n`)
    instance.recall = {
      memex: { root: recall, binary: memex, claude, clis: [], exclude: [], embeddings: false, schedule: { every: 'day', hour: 18 } },
    }
    await writeConfig(instance)
    const env = {
      ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, '.config'),
      XDG_DATA_HOME: join(home, '.local/share'), XDG_STATE_HOME: join(home, '.local/state'),
    }
    const run = (args: string[]) => execFileSync(process.execPath, [
      '--import', 'tsx', 'apps/cli/src/bin.ts', 'recall', ...args,
    ], { env, encoding: 'utf8', timeout: 30_000 })
    run(['index', '--folder', instance.folder])

    for (const query of ['invoce dates acount', 'invoce datse acount']) {
      const raw = execFileSync(memex, [
        'search', '--no-update-check', '--non-interactive', '--root', recall, '--mode', 'lexical',
        '--format', 'json', '--full', '--limit', '10', query,
      ], { env, encoding: 'utf8', timeout: 30_000 })
      expect(raw).not.toContain(intake.prior.rule)

      const output = run(['--folder', instance.folder, '--json', '--limit', '10', query])
      const hits = JSON.parse(output) as Array<{ text: string }>
      expect(hits[0]?.text).toBe(intake.prior.rule)
    }
  }, 100_000)
  it.todo('starts from a pasted ticket in Cursor and resumes the same session at both stops; seam: daemon handoff launcher and Cursor adapter')
})

describe('dispatch during the recorded day', () => {
  it('keeps a disabled lane from dispatching and retains rows over its seat limit', async () => {
    const day = await simulation()
    try {
      await writeConfig({ ...day.config, lanes: day.config.lanes.map(lane => ({ ...lane, on: false })) })
      day.template.caps.total = 1
      const ids = dayJob.queue.rows.map(item => item.id)
      await day.rows(ids.map(id => row(day.root, id)))
      await day.controller.tick()
      expect(day.launched).toEqual([])
      expect(day.controller.state.rows.map(item => item.id)).toEqual(ids)
      for (const id of ids) {
        expect(day.controller.state.history).toContainEqual(expect.objectContaining({
          row: id, action: 'wait', reason: 'lane-disabled',
        }))
      }

      await day.rows([])
      await day.restart()
      await writeConfig(day.config)
      await day.controller.tick()
      expect(day.launched).toEqual([ids[0]])
      expect(day.controller.state.history).toContainEqual(expect.objectContaining({
        row: ids[1], action: 'wait', reason: 'total-cap',
      }))
      await day.finish(ids[0]!)
      await day.controller.tick()
      expect(day.launched).toEqual(ids)
    } finally { await day.close() }
  })

})

describe('switching a weekly lane off while it works', () => {
  // Every await between the tick's first lane read and the pane opening can outlive a switch-off.
  it.each(['second device probe', 'release check', 'pool admission', 'dispatch recheck', 'first launch'])('starts nothing more when the lane goes off during the %s', async moment => {
    const day = await simulation()
    try {
      const off = () => writeConfig({ ...day.config, lanes: day.config.lanes.map(lane => ({ ...lane, on: false })) })
      const { dependencies } = day.options
      const { readDevice } = dependencies, { codex } = dependencies.daemon.taskAdapters, { start } = codex
      let probes = 0, budgets = 0
      dependencies.readDevice = async () => { if (++probes === 2 && moment === 'second device probe') await off(); return readDevice() }
      codex.start = async request => { const pane = await start(request); if (moment === 'first launch') await off(); return pane }
      if (moment === 'release check') Object.assign(dependencies, { beforeRun: async () => { await off(); return { release: async () => {} } } })
      day.config.pools!['codex'] = { concurrency: 6, budget: { shape: 'window', ceilingPct: 90, pace: 'none' } }
      await writeConfig(day.config)
      // The input refresh reads the Codex pool first, then admission reads its budget and dispatch reads it again.
      Object.assign(dependencies.daemon, { readPoolBudget: async () => {
        budgets++
        if (budgets === 2 && moment === 'pool admission' || budgets === 3 && moment === 'dispatch recheck') await off()
        return { kind: 'reading', percent: 1, readAt: Number(dependencies.now()) }
      } })
      await day.restart()
      const ids = dayJob.queue.rows.map(item => item.id)
      await day.rows(ids.map(id => row(day.root, id, 'unity', 'codex')))
      await day.controller.tick()
      if (moment === 'pool admission') expect(budgets).toBe(2) // dispatch, which may prepare a host, never began
      if (moment === 'dispatch recheck') expect(budgets).toBe(3)
      const started = moment === 'first launch' ? [ids[0]] : []
      expect(day.launched).toEqual(started)
      expect(day.controller.state.rows.map(item => item.id)).toEqual(ids)
      for (const id of ids.slice(started.length)) {
        expect(day.controller.state.history).toContainEqual(expect.objectContaining({ row: id, action: 'wait', reason: 'lane-disabled' }))
      }
      expect(day.controller.state.runs.filter(run => run.stopped !== null)).toEqual([])
      expect(day.controller.state.runs).toHaveLength(moment === 'release check' ? 0 : 1)

      await writeConfig(day.config)
      Object.assign(dependencies, { beforeRun: undefined })
      codex.start = start
      await day.controller.tick()
      expect(day.launched).toEqual(ids)
    } finally { await day.close() }
  })

  it.each(['same window', 'next window', 'restart', 'unreadable config'])('keeps low-disk protection for running work while the lane is held: %s', async scenario => {
    const day = await simulation()
    try {
      const [first, second] = dayJob.queue.rows.map(item => item.id) as [string, string]
      await day.rows([row(day.root, first)])
      await day.controller.tick()
      expect(day.launched).toEqual([first])
      await day.rows([row(day.root, first), row(day.root, second)])
      const file = join(day.config.folder, 'positronic.config.json')
      if (scenario === 'unreadable config') await writeFile(file, '{')
      else await writeConfig({ ...day.config, lanes: day.config.lanes.map(lane => ({ ...lane, on: false })) })
      if (scenario === 'restart') await day.restart()
      day.at(scenario === 'next window' ? '13:00:00' : '09:01:00')
      await day.controller.tick()
      expect(day.offloads).toBe(0)

      day.health({ ...healthy, diskFreeGB: 39 })
      for (const minute of ['01', '02']) {
        day.at(`${scenario === 'next window' ? 13 : 9}:${minute}:00`.padStart(8, '0'))
        await day.controller.tick()
        expect(day.offloads).toBe(1)
        expect(day.messages).toEqual([
          ...scenario === 'unreadable config' ? [expect.stringContaining('holds every start')] : [],
          'Run stopped: disk space still low after offload.',
        ])
      }
      expect(day.controller.state.runs).toMatchObject([{ stopped: 'disk-low' }])
      expect(day.controller.state.running.map(item => item.id)).toEqual([first])
      expect(day.launched).toEqual([first])
      expect(day.controller.state.history).toContainEqual(expect.objectContaining({
        row: second, action: 'wait', reason: scenario === 'unreadable config' ? 'lane-setting-unreadable' : 'lane-disabled',
      }))
    } finally { await day.close() }
  })

})

describe('delivery to the desk during the recorded day', () => {
  it.each(['claude', 'codex'] as const)('delivers the budget question once at the end of the %s chat turn', async harness => {
    const config = { name: 'desk', session: 'desk', chat: { harness } } as InstallConfig
    const prompts: string[][] = []
    let status = 'working'
    const chat = herdrChatReportBack(config, join(await tempRoot(), 'chat-reports'), (_program, args) => {
      if (args[3] === 'prompt') {
        prompts.push(args)
        return ''
      }
      expect(args).toEqual(['--session', 'desk', 'agent', 'get', 'desk'])
      return JSON.stringify({ result: { agent: { agent_status: status } } })
    })
    const body = dayJob.credit.ask.prompt
    await chat.deliver(config.name, body, 'credit-ask')
    await chat.flush()
    expect(await chat.isWaiting('credit-ask')).toBe(true)
    expect(prompts).toEqual([])
    status = 'idle'
    await chat.flush()
    await chat.flush()
    expect(await chat.isWaiting('credit-ask')).toBe(false)
    expect(prompts).toEqual([['--session', 'desk', 'agent', 'prompt', 'desk', body]])
  })
})

describe('the daemon checks the recorded result before accepting it', () => {
  it.each(['valid', 'missing', 'empty', 'outside', 'symlink', 'undeclared'])('checks the output when the file is %s', async scenario => {
    const root = await tempRoot()
    const cwd = join(root, 'repo')
    const sentinelsDir = join(root, 'sentinels')
    await mkdir(sentinelsDir)
    await writeResult(cwd)
    const { sentinel } = dayJob
    const [spec, report] = sentinel.produced
    const path = scenario === 'outside' ? '../outside.md' : report.path
    const file = join(cwd, report.path)
    await writeFile(join(root, 'outside.md'), 'Other work')
    if (scenario === 'missing' || scenario === 'symlink') await rm(file)
    if (scenario === 'symlink') await symlink(join(root, 'outside.md'), file)
    if (scenario === 'empty') await writeFile(file, '')
    if (scenario === 'undeclared') await writeFile(join(cwd, 'extra.mp4'), 'film')
    await repository('sentinel').write(join(sentinelsDir, sentinel.task + '.json'), {
      ...sentinel, produced: [spec, { ...report, path }],
      checks: [{ kind: 'self-check', name: 'review', result: 'passed', evidence: 'Reviewed the spec' }],
    })
    const task = taskFrom({ ...dayJob.queue.rows[0]!, cwd })
    const initial = { ...seed(), queue: [task], started: [task.id], firstStarts: [{ task: task.id, at: instant(1) }] }
    // A sibling run reads the same record to decide whether the row still holds its seat.
    const running = { task, pane: paneId('result-pane'), since: instant(1) }
    expect(await siblingFinished(initial, running, sentinelsDir, join(root, 'done'))).toBe(scenario === 'valid')
    const log = await FileEventLog.open(absPath(root), runId('day-result'))
    try {
      await readSentinels(log, initial, { sentinelsDir, now: instant(Date.now()) })
      const events = await log.events()
      const seen = events.filter(event => event.kind === 'sentinel.seen')
      if (scenario === 'valid') {
        expect(seen).toMatchObject([{ task: task.id, produced: sentinel.produced }])
      } else {
        expect(seen).toEqual([])
        expect(events).toMatchObject([{ kind: 'fault.raised', fault: {
          kind: 'sentinel-unreadable', task: task.id,
          detail: expect.stringContaining(scenario === 'undeclared' ? 'extra.mp4' : path),
        } }])
      }
    } finally { await log.close() }
  })
})
