/**
 * **Engine values, copied field by field into the version 1 wire shapes.**
 *
 * Nothing here, except `recapView`, spreads an engine object. Each view names the fields it keeps
 * and turns an absent optional into `null`, so a field the engine adds stays
 * out of the model until `read-model-schema.ts` names it, and a field the
 * engine renames or retypes stops this file compiling. `recapView` is the one
 * exception: it feeds `recap.ts`, is not a version 1 wire shape, and keeps an
 * absent optional as `undefined`.
 */

import type { Completion } from './completion.js'
import { queueView, spendFor } from './event.js'
import type { Escalation, EscalationAnswer, NothingFits, PushReport, RunState, Stop } from './event.js'
import type { Fault } from './fault.js'
import type { JsonValue } from './primitives.js'
import type { Origin, QueuedTask } from './queue.js'
import type { ReadModel } from './read-model.js'
import { PROMPT_KINDS } from './prompt.js'
import type { WeekReading, WindowReading } from './window.js'

type Run = ReadModel['run']
type Pools = ReadModel['pools']
type Window = ReadModel['window']
type Row = ReadModel['rows'][number]
type Blockers = ReadModel['blockers']
type Prompts = ReadModel['prompts']
type FaultView = NonNullable<Blockers['fault']>['fault']
export type Known = (field: ReadModel['unrecorded'][number]) => boolean

/** Inputs recap needs, read out of run state at the read-model boundary. Some values (queue entries, faults, `settled`, `stopped`) are the engine's own read-only objects, not copies. */
export function recapView(state: RunState) {
  return {
    queue: queueView(state),
    spends: new Map(state.queue.map(({ id }) => [id, spendFor(state, id)] as const)),
    facts: {
      owed: [...state.owed],
      sentinels: state.sentinels.map((sentinel) => ({
        task: sentinel.task,
        outcome: sentinel.outcome,
        next: sentinel.next,
        started: state.started.includes(sentinel.task),
        produced: sentinel.produced?.map((item) => ({ ...item })),
        blocked: sentinel.status === 'blocked',
      })),
      abandoned: state.abandoned.map(({ task, why, at }) => ({ task, why, at })),
      started: [...state.started],
      heldRows: (state.heldRows ?? []).map(({ task, why }) => ({ task, why })),
      unsignedCommits: [...(state.unsignedCommits ?? [])],
    },
    openDecisions: [...state.openDecisions],
    faults: state.faults.map(({ fault, at }) => ({ fault, at })),
    running: state.running.map(({ task, since }) => ({ task, since })),
    settled: state.settled,
    stopped: state.stopped,
    undelivered: state.undelivered.map(({ prompt, to, why, at }) => ({ prompt, to, why, at })),
    refusedRows: state.refusedRows.map(({ row, why }) => ({ row, why })),
    ambiguities: state.ambiguities.map(({ name, chose, alsoNamed, at }) => ({
      name,
      chose: chose.name,
      alsoNamed: alsoNamed.map((candidate) => candidate.name),
      at,
    })),
    routing: [...(state.routing ?? [])],
    deskShare: state.deskShare ?? null,
  }
}

export function runView(state: RunState, known: Known): Run {
  return {
    id: state.runId,
    lane: state.lane,
    title: state.title,
    phase: state.phase,
    zone: known('/run/zone') ? state.zone : null,
    startedAt: state.startedAt,
    deadline: known('/run/deadline') ? state.deadline : null,
    stopped: state.stopped === null ? null : said(state.stopped),
    grounded: state.grounded === null ? null : said(state.grounded),
    overran: state.overran === null ? null : { at: state.overran.at, phase: state.overran.phase },
    settled: state.settled === null
      ? null
      : { dirty: [...state.settled.dirty], push: pushView(state.settled.push), at: state.settled.at },
    holdUntil: state.holdUntil,
    droppedTail: state.droppedTail,
  }
}

function said(stop: Stop): NonNullable<Run['stopped']> {
  return { at: stop.at, by: originView(stop.by) }
}

function originView(origin: Origin): NonNullable<Run['stopped']>['by'] {
  switch (origin.kind) {
    case 'schedule': return { kind: origin.kind }
    case 'source': return { kind: origin.kind, source: origin.source }
    case 'agent': return { kind: origin.kind, session: origin.session }
    case 'human': return { kind: origin.kind, via: origin.via }
    case 'core': return { kind: origin.kind, rule: origin.rule }
  }
}

function pushView(push: PushReport): NonNullable<Run['settled']>['push'] {
  switch (push.kind) {
    case 'pushed': return { kind: push.kind, commits: push.commits }
    case 'up-to-date': return { kind: push.kind }
    case 'credentials-locked': return { kind: push.kind, detail: push.detail }
    case 'refused': return { kind: push.kind, detail: push.detail }
    case 'not-attempted': return { kind: push.kind, why: push.why }
  }
}

export function poolsView(state: RunState, known: Known): Pools {
  const pools = known('/pools/configuration') ? state.pools ?? null : null
  return {
    configuration: pools === null ? null : Object.fromEntries(Object.entries(pools).map(([name, pool]) => [name, {
      concurrency: pool.concurrency,
      parent: pool.parent ?? null,
      arm: pool.arm ?? null,
      benched: pool.benched ?? false,
      budget: pool.budget === undefined
        ? null
        : pool.budget.shape === 'window' ? { shape: 'window', ceilingPct: pool.budget.ceilingPct } : { shape: pool.budget.shape },
    }])),
    readings: Object.fromEntries(Object.entries(state.poolReadings ?? {}).map(([name, reading]) => [name,
      reading.shape === 'window'
        ? { shape: 'window', percent: reading.percent, readAt: reading.readAt ?? null, paceGap: reading.paceGap ?? null, held: reading.held ?? null }
        : { shape: reading.shape },
    ])),
    stats: state.poolStats.map((stat) => ({
      pool: stat.pool,
      starts: stat.starts.map(({ chainIndex, count }) => ({ chainIndex, count })),
      waitedSeconds: stat.waitedSeconds,
      saturationFalls: stat.saturationFalls,
      faultFalls: stat.faultFalls,
    })),
  }
}

export function windowView(state: RunState, known: Known): Window {
  const high = known('/window/high') ? state.windowHigh ?? null : null
  return {
    readings: state.readings.map(readingView),
    high: high === null ? null : { percent: high.percent, until: high.until, from: high.from },
    reset: known('/window/reset') ? state.windowReset ?? null : null,
    week: state.week === null ? null : weekView(state.week),
    weekAtStart: state.weekAtStart === null ? null : weekView(state.weekAtStart),
    weekReads: state.weekReads.map(weekView),
  }
}

function readingView(reading: WindowReading): Window['readings'][number] {
  if (reading.kind === 'absent') return { kind: 'absent', source: reading.source }
  return {
    kind: 'reading',
    percent: reading.percent,
    resetFace: reading.resetFace,
    resetAt: reading.resetAt ?? null,
    weekPercent: reading.weekPercent ?? null,
    weekResetAt: reading.weekResetAt ?? null,
    instrument: reading.instrument ?? null,
    readAt: reading.readAt,
    source: reading.source,
    paneState: reading.paneState,
  }
}

function weekView(week: WeekReading): NonNullable<Window['week']> {
  return { percent: week.percent, from: week.from, readAt: week.readAt, resetAt: week.resetAt }
}

export function rowView(queued: QueuedTask): Row {
  const { task } = queued
  const row = {
    id: task.id,
    project: task.project ?? null,
    brief: task.brief,
    budget: task.budget,
    minutes: task.minutes,
    lock: task.lock,
    cwd: task.cwd ?? null,
  }
  switch (queued.kind) {
    case 'pending': return { kind: queued.kind, ...row }
    case 'running': return { kind: queued.kind, ...row, pane: queued.pane, since: queued.since }
    case 'resolved': return { kind: queued.kind, ...row, completion: completionView(queued.completion) }
  }
}

function completionView(completion: Completion): Extract<Row, { kind: 'resolved' }>['completion'] {
  switch (completion.kind) {
    case 'finished': return { kind: completion.kind, at: completion.at, outcome: completion.outcome, next: completion.next }
    case 'unchecked': return {
      kind: completion.kind,
      at: completion.at,
      outcome: completion.outcome,
      next: completion.next,
      problems: completion.problems.map((problem) =>
        problem.kind === 'missing-self-check' ? { kind: problem.kind } : { kind: problem.kind, name: problem.name }),
    }
    case 'held': return { kind: completion.kind, reason: completion.reason }
    case 'abandoned': return {
      kind: completion.kind,
      at: completion.at,
      // Both existing wire versions describe an exhausted time budget this way.
      why: completion.why === 'deadline' ? 'budget-exceeded' : completion.why,
      lastSignal: { kind: completion.lastSignal.kind, at: completion.lastSignal.at },
    }
    case 'never-started': return { kind: completion.kind }
    case 'moving':
    case 'status-check':
    case 'approach-change':
    case 'task.stuck': return { kind: 'supervision', decision: completion.kind, model: null }
    case 'model-step-up': return { kind: 'supervision', decision: completion.kind, model: completion.model }
  }
}

export function blockersView(state: RunState): Blockers {
  return {
    heldRows: (state.heldRows ?? []).map(({ task, cwd, file, why }) => ({ task, cwd, file, why })),
    limited: (state.limited ?? []).map(({ task, until, owed, since }) => ({ task, until, owed, since: since ?? null })),
    runnerWaits: state.runnerWaits.map(({ task, pool, chainIndex, since, accountedSeconds }) => ({ task, pool, chainIndex, since, accountedSeconds })),
    locks: state.locks.map(({ lock, by, run }) => ({ lock, by, run: run ?? null })),
    fault: state.fault === null ? null : {
      fault: faultView(state.fault.fault),
      since: state.fault.since,
      attempts: state.fault.attempts.map(({ at, what, result }) => ({ at, what, result })),
    },
    faults: state.faults.map(({ fault, at }) => ({ fault: faultView(fault), at })),
    nothingFits: state.nothingFits === null ? null : nothingFitsView(state.nothingFits),
    refusedRows: state.refusedRows.map(({ row, why }) => ({ row, why })),
    unreadFiles: (state.unreadFiles ?? []).map(({ file, why }) => ({ file, why })),
    world: {
      finished: [...state.world.finished],
      paths: [...state.world.paths],
      signals: state.world.signals.map(({ source, at, kind, payload }) => ({ source, at, kind, payload: json(payload) })),
    },
  }
}

type Json = Extract<FaultView, { kind: 'unknown' }>['snapshot']

/** A JSON value the engine holds read-only, copied into the plain JSON the wire carries. */
function json(value: JsonValue): Json {
  return JSON.parse(JSON.stringify(value)) as Json
}

function faultView(fault: Fault): FaultView {
  switch (fault.kind) {
    case 'harness-unreachable': return { kind: fault.kind, detail: fault.detail }
    case 'workspace-locked': return { kind: fault.kind, path: fault.path }
    case 'workspace-contended': return { kind: fault.kind, path: fault.path, why: fault.why }
    case 'credentials-locked': return { kind: fault.kind, op: fault.op }
    case 'append-failed': return { kind: fault.kind, detail: fault.detail }
    case 'budget-exceeded': return { kind: fault.kind, task: fault.task, spent: fault.spent }
    case 'status-line-unparseable': return { kind: fault.kind, panes: fault.panes }
    case 'control-malformed': return { kind: fault.kind, path: fault.path, detail: fault.detail }
    case 'agent-busy': return { kind: fault.kind, agent: fault.agent, resends: fault.resends }
    case 'agent-blocked': return { kind: fault.kind, agent: fault.agent, detail: fault.detail, dialog: fault.dialog }
    case 'agent-start-refused':
      return { kind: fault.kind, agent: fault.agent, task: fault.task, attempts: fault.attempts, detail: fault.detail }
    case 'source-dead': return { kind: fault.kind, source: fault.source, detail: fault.detail }
    case 'sentinel-unreadable': return { kind: fault.kind, task: fault.task, detail: fault.detail }
    case 'unknown': return { kind: fault.kind, detail: fault.detail, snapshot: json(fault.snapshot) }
  }
}

function nothingFitsView(fits: NonNullable<RunState['nothingFits']>): NonNullable<Blockers['nothingFits']> {
  const cutoff = (n: NothingFits): n is Extract<NothingFits, { by: 'the-deadline' }> => n.by === 'the-deadline'
  if (cutoff(fits)) {
    return {
      by: 'the-deadline',
      at: fits.at,
      left: fits.left,
      shortest: { task: fits.shortest.task, needs: fits.shortest.needs },
      rows: fits.rows.map(({ task, needs }) => ({ task, needs })),
      closing: fits.closing,
    }
  }
  return {
    by: 'the-room',
    at: fits.at,
    headroom: fits.headroom,
    cheapest: { task: fits.cheapest.task, ask: fits.cheapest.ask },
    rolls: fits.rolls,
    fresh: fits.fresh,
    verdict: fits.verdict,
    rows: fits.rows.map(({ task, ask }) => ({ task, ask })),
  }
}

export function promptsView(state: RunState, lastSent: Prompts['lastSent']): Prompts {
  const asked: Prompts['asked'] = {}
  for (const kind of PROMPT_KINDS) {
    const ask = state.asked[kind]
    if (ask !== undefined) asked[kind] = { since: ask.since, asks: ask.asks, landed: ask.landed, answeredAt: ask.answeredAt ?? null }
  }
  return {
    asked,
    putting: [...(state.putting ?? [])],
    escalation: state.escalation === null ? null : escalationView(state.escalation),
    decisions: state.openDecisions.map(({ id }) => ({ id })),
    undelivered: state.undelivered.map(({ prompt, to, why, at }) => ({ prompt, to, why, at })),
    lastSent,
  }
}

function escalationView(escalation: Escalation): NonNullable<Prompts['escalation']> {
  return {
    since: escalation.since,
    id: escalation.id ?? null,
    prompt: escalation.prompt,
    asks: escalation.asks,
    malformed: escalation.malformed,
    answers: escalation.answers.map(answerView),
  }
}

function answerView(answer: EscalationAnswer): NonNullable<Prompts['escalation']>['answers'][number] {
  switch (answer.kind) {
    case 'recovered': return {
      kind: answer.kind, at: answer.at, what: answer.what,
      commands: answer.commands.map(({ kind }) => kind === 'wrap-up' ? 'nudge' : kind),
    }
    case 'stuck': return { kind: answer.kind, at: answer.at, why: answer.why, needsHim: answer.needsHim }
    case 'rejected': return { kind: answer.kind, at: answer.at, detail: answer.detail }
  }
}

export function producedView(state: RunState): ReadModel['produced'] {
  return state.sentinels.map(({ task, produced }) => ({
    task,
    artifacts: (produced ?? []).map(({ kind, title, path, lead, url }) => ({ kind, title, path, lead: lead ?? null, url: url ?? null })),
  }))
}
