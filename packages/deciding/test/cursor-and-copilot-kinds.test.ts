/**
 * `cursor` and `copilot` are runner kinds a row can name. Herdr starts each by
 * its own executable, so what the core owns is the row's resolution, the
 * arguments after `--`, which models each may start, and a budget shape that
 * needs no reader: neither CLI reports a window or a spend.
 *
 * Every fixture here is written by hand; nothing runs either CLI.
 */

import { describe, expect, it } from 'vitest'

import { runnerSpend } from '../src/calibrate.js'
import { RunnerEntry, TASK_AGENT_KINDS, loadConfig } from '../src/config.js'
import type { TaskAgentsConfig } from '../src/config.js'
import { decide } from '../src/decide.js'
import { EMPTY_RUN_STATE } from '../src/event.js'
import type { RunSeed, RunState, Task } from '../src/index.js'
import {
  HAS_WINDOW_READER,
  overPoolBudget,
  poolHeadroom,
  readerKindForPool,
} from '../src/pool-budget.js'
import {
  clockFace,
  costPerPoint,
  dollars,
  instant,
  mins,
  paneId,
  percent,
  taskId,
  zone,
} from '../src/primitives.js'
import { argsFor, pinnedChainFor, whyModelCannotRun } from '../src/task-agent.js'

const AGENT_REPO = '/Users/someone/projects/assistant'

const TABLE: TaskAgentsConfig = {
  default: {},
  byClass: {
    notes: { kind: 'cursor', model: 'gpt-5', pool: 'cursor' },
    triage: { kind: 'copilot', model: 'claude-sonnet-4.5', effort: 'high', pool: 'copilot' },
  },
}

describe('a cursor row', () => {
  it('loads from a queue row and from a config class', () => {
    expect(RunnerEntry.safeParse({ kind: 'cursor', model: 'gpt-5' }).success).toBe(true)
    expect(RunnerEntry.safeParse({ kind: 'copilot' }).success).toBe(true)
    expect(TASK_AGENT_KINDS).toContain('cursor')
    expect(TASK_AGENT_KINDS).toContain('copilot')
  })

  it('resolves to kind cursor with the arguments cursor-agent takes', () => {
    const [chosen] = pinnedChainFor({ class: 'notes' }, TABLE, 'claude', undefined)
    expect(chosen?.kind).toBe('cursor')
    expect(argsFor(chosen?.kind ?? '', chosen ?? {}, AGENT_REPO)).toEqual([
      '--force',
      '--model',
      'gpt-5',
    ])
  })

  it('sends no effort, which cursor-agent has no flag for', () => {
    expect(argsFor('cursor', { model: 'composer-1', effort: 'high' })).toEqual([
      '--force',
      '--model',
      'composer-1',
    ])
  })

  it('names a row override over its class', () => {
    const [chosen] = pinnedChainFor(
      { class: 'triage', agent: { kind: 'cursor', model: 'sonnet-4.5' } },
      TABLE,
      'claude',
      undefined,
    )
    expect(chosen?.kind).toBe('cursor')
    expect(chosen?.model).toBe('sonnet-4.5')
  })
})

describe('a copilot row', () => {
  it('resolves to kind copilot with model, effort, tool approval and the var grant', () => {
    const [chosen] = pinnedChainFor({ class: 'triage' }, TABLE, 'claude', undefined)
    expect(chosen?.kind).toBe('copilot')
    expect(argsFor(chosen?.kind ?? '', chosen ?? {}, AGENT_REPO)).toEqual([
      '--allow-all-tools',
      `--add-dir=${AGENT_REPO}/var`,
      '--model=claude-sonnet-4.5',
      '--effort=high',
    ])
  })
})

describe('which models each may start', () => {
  it('lets both start Claude and GPT models, which each sells', () => {
    for (const kind of ['cursor', 'copilot'] as const) {
      expect(whyModelCannotRun({ kind, model: 'claude-opus-5' })).toBeNull()
      expect(whyModelCannotRun({ kind, model: 'gpt-5' })).toBeNull()
      expect(whyModelCannotRun({ kind, model: 'o4-mini' })).toBeNull()
    }
  })

  it('keeps composer on Cursor', () => {
    expect(whyModelCannotRun({ kind: 'cursor', model: 'composer-1' })).toBeNull()
    expect(whyModelCannotRun({ kind: 'copilot', model: 'composer-1' })).toBe(
      'the copilot runner cannot start composer-1 — composer-* models run on cursor',
    )
    expect(whyModelCannotRun({ kind: 'claude', model: 'composer-1' })).not.toBeNull()
  })

  it('still keeps GPT off Claude and Claude off Codex, and says where each runs', () => {
    expect(whyModelCannotRun({ kind: 'claude', model: 'gpt-5' })).toBe(
      'the claude runner cannot start gpt-5 — gpt-* models run on codex, cursor or copilot',
    )
    expect(whyModelCannotRun({ kind: 'codex', model: 'claude-opus-5' })).toBe(
      'the codex runner cannot start claude-opus-5 — claude-* models run on claude, cursor or copilot',
    )
  })
})

describe('what a cursor or copilot task costs', () => {
  it('is unmeasured with the reason, never a dollar zero', () => {
    expect(runnerSpend('cursor', instant(0))).toEqual({
      kind: 'unmeasured',
      runner: 'cursor',
      why: 'Cursor reports tokens and context, not dollar spend or a window',
    })
    expect(runnerSpend('copilot', instant(0))?.kind).toBe('unmeasured')
  })
})

/* ------------------------------------------------------------ the seat -- */

const NOW = instant(1_787_461_650_000)

/** The Claude window past its ceiling, so only a pool that is not Claude's can start. */
const SPENT = [
  {
    kind: 'reading' as const,
    percent: percent(97),
    resetFace: clockFace('5:00am'),
    readAt: NOW,
    source: paneId('pane'),
    paneState: 'working' as const,
  },
]

const row = (id: string, cls: string): Task => ({
  id: taskId(id),
  budget: dollars(1),
  minutes: mins(10),
  lock: null,
  brief: 'queue/x.md',
  class: cls,
})

const seed: RunSeed = {
  zone: zone('America/New_York'),
  rate: costPerPoint(0.39),
  ceiling: percent(85),
  deadline: null,
  concurrency: 5,
  idleSpan: mins(20),
  refill: false,
  recapWait: mins(10),
  taskKind: 'claude',
  taskAgents: TABLE,
  pools: {
    cursor: { concurrency: 2, budget: { shape: 'seat' } },
    copilot: { concurrency: 1, budget: { shape: 'seat' } },
  },
}

const state = (over: Partial<RunState> = {}): RunState => ({
  ...EMPTY_RUN_STATE(seed),
  phase: 'dispatching',
  readings: SPENT,
  ...over,
})

describe('a seat pool', () => {
  it('has room with nothing read, and is never over', () => {
    expect(overPoolBudget({ shape: 'seat' }, null)).toBe(false)
    expect(poolHeadroom({ shape: 'seat' }, null)).toEqual({ kind: 'unlimited' })
  })

  it('starts cursor rows up to its concurrency, with no reading and the Claude window spent', () => {
    const out = decide(
      state({ queue: [row('a', 'notes'), row('b', 'notes'), row('c', 'notes')] }),
      NOW,
    )
    const started = out.commands.flatMap((c) => (c.kind === 'start-task' ? [c.task] : []))
    expect(started).toEqual([taskId('a'), taskId('b')])
  })

  it('starts a copilot row beside them, in its own seat', () => {
    const out = decide(state({ queue: [row('a', 'notes'), row('t', 'triage')] }), NOW)
    const started = out.commands.flatMap((c) => (c.kind === 'start-task' ? [c.task] : []))
    expect(started).toEqual([taskId('a'), taskId('t')])
  })
})

describe('which kinds have a budget reader', () => {
  it('is Claude and Codex, and none of the unmetered runners', () => {
    expect(HAS_WINDOW_READER).toEqual({
      claude: true,
      codex: true,
      pi: false,
      cursor: false,
      copilot: false,
      opencode: false,
      agy: false,
    })
  })

  it('finds the kind that feeds a cursor or copilot pool', () => {
    expect(readerKindForPool('cursor', TABLE, TASK_AGENT_KINDS, undefined)).toBe('cursor')
    expect(readerKindForPool('copilot', TABLE, TASK_AGENT_KINDS, undefined)).toBe('copilot')
  })
})

describe('the config', () => {
  it('loads a cursor class paced as a seat', () => {
    const out = loadConfig({
      version: 1,
      agent: { name: 'the-assistant', repo: AGENT_REPO },
      zone: 'UTC',
      lanes: {},
      budget: { windowCeilingPct: 85, dollarsPerAgentMinute: 0.08 },
      pools: { cursor: { concurrency: 2, budget: { shape: 'seat' } } },
      taskAgents: { byClass: { notes: { kind: 'cursor', pool: 'cursor' } } },
    })
    expect(out.kind).toBe('loaded')
  })
})
