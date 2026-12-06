/**
 * The rule a run applies to herdr's workspaces at the claim: close each one
 * older than the limit, except the ones something still needs.
 *
 * The ids and ages below are the machine's own from the night of 17 September,
 * when 61 Claude Code sessions from days of runs filled a 48 GB Mac and it
 * reset. `sweep.ts` holds the rest of that story.
 */

import { describe, expect, it } from 'vitest'

import type { LiveWorkspace, PaneHistory, SweepInput, WorkspaceAgent } from '../src/index.js'
import {
  NO_PANE_HISTORY,
  agentName,
  compareWorkspaceIds,
  hours,
  instant,
  paneHistoryOf,
  sweepWorkspaces,
  workspaceOfPane,
} from '../src/index.js'

const NOW = instant(Date.UTC(2026, 8, 17, 4, 45))
const ago = (h: number) => instant(NOW - h * 3_600_000)
const ASSISTANT = agentName('assistant')

const idle = (name: string | null = null): WorkspaceAgent => ({ name, lifecycle: 'idle' })
const ws = (id: string, agents: readonly WorkspaceAgent[] = [idle()]): LiveWorkspace => ({
  id,
  label: `label-of-${id}`,
  agents,
})

const history = (parts: Partial<PaneHistory>): PaneHistory => ({ ...NO_PANE_HISTORY, ...parts })

const input = (over: Partial<SweepInput>): SweepInput => ({
  now: NOW,
  olderThan: hours(48),
  assistant: ASSISTANT,
  workspaces: [],
  history: NO_PANE_HISTORY,
  ...over,
})

describe('the order herdr mints workspace ids in', () => {
  it('puts a shorter id first, then 0-9 before A-Z', () => {
    const minted = ['w1', 'wC', 'wE3', 'wEN', 'wQB', 'wR3', 'wRR', 'wRS', 'wRV', 'wRY']
    const shuffled = [...minted].reverse()
    expect(shuffled.sort(compareWorkspaceIds)).toEqual(minted)
  })

  it('calls an id equal to itself', () => {
    expect(compareWorkspaceIds('wRY', 'wRY')).toBe(0)
  })

  it('reads the workspace out of a pane id', () => {
    expect(workspaceOfPane('wRY:p1')).toBe('wRY')
    expect(workspaceOfPane('wRY')).toBeNull()
    expect(workspaceOfPane(':p1')).toBeNull()
  })
})

describe('an age read from the logs', () => {
  it('closes a workspace a logged event proves older than the limit', () => {
    const verdicts = sweepWorkspaces(
      input({
        workspaces: [ws('wQB')],
        history: history({ firstNamed: new Map([['wQB', ago(60)]]) }),
      }),
    )
    expect(verdicts).toEqual([
      {
        kind: 'close',
        workspace: 'wQB',
        label: 'label-of-wQB',
        age: hours(60),
        basis: 'logged',
      },
    ])
  })

  it('says nothing about a workspace younger than the limit', () => {
    const verdicts = sweepWorkspaces(
      input({
        workspaces: [ws('wRY')],
        history: history({ firstNamed: new Map([['wRY', ago(1)]]) }),
      }),
    )
    expect(verdicts).toEqual([])
  })

  it('takes the limit it is given', () => {
    const verdicts = sweepWorkspaces(
      input({
        olderThan: hours(12),
        workspaces: [ws('wRY')],
        history: history({ firstNamed: new Map([['wRY', ago(13)]]) }),
      }),
    )
    expect(verdicts.map((v) => v.kind)).toEqual(['close'])
  })
})

describe('an age read from id order', () => {
  /** `wPW` was the newest workspace the logs proved 48 hours old that night. */
  const logs = history({
    firstNamed: new Map([
      ['wPW', ago(50)],
      ['wRY', ago(1)],
    ]),
  })

  it('closes a workspace no log names when its id sorts before one proved old', () => {
    const verdicts = sweepWorkspaces(
      input({ workspaces: [ws('w1'), ws('wNG')], history: logs }),
    )
    expect(verdicts).toEqual([
      {
        kind: 'close',
        workspace: 'w1',
        label: 'label-of-w1',
        age: hours(50),
        basis: 'id-order',
      },
      {
        kind: 'close',
        workspace: 'wNG',
        label: 'label-of-wNG',
        age: hours(50),
        basis: 'id-order',
      },
    ])
  })

  it('leaves one that sorts after every old workspace alone', () => {
    const verdicts = sweepWorkspaces(input({ workspaces: [ws('wR3')], history: logs }))
    expect(verdicts).toEqual([])
  })

  it('leaves everything alone when no log proves anything old', () => {
    const young = history({ firstNamed: new Map([['wRY', ago(1)]]) })
    expect(sweepWorkspaces(input({ workspaces: [ws('w1')], history: young }))).toEqual([])
    expect(sweepWorkspaces(input({ workspaces: [ws('w1')] }))).toEqual([])
  })

  it('takes the oldest workspace sorting after it, which is the tightest bound', () => {
    const two = history({
      firstNamed: new Map([
        ['wNG', ago(100)],
        ['wPW', ago(50)],
      ]),
    })
    const [verdict] = sweepWorkspaces(input({ workspaces: [ws('wC')], history: two }))
    expect(verdict?.age).toBe(hours(100))
  })

  /**
   * A logged age is the workspace's own evidence and wins, even when id order
   * would call it older. If the two disagree, herdr has handed out an id again.
   */
  it('never overrides a logged age with id order', () => {
    const both = history({
      firstNamed: new Map([
        ['wC', ago(2)],
        ['wPW', ago(50)],
      ]),
    })
    expect(sweepWorkspaces(input({ workspaces: [ws('wC')], history: both }))).toEqual([])
  })
})

describe('what is kept whatever its age', () => {
  const old = history({ firstNamed: new Map([['wZZ', ago(270)]]) })
  const keptFor = (w: LiveWorkspace, h: PaneHistory = old) =>
    sweepWorkspaces(input({ workspaces: [w], history: h })).map((v) =>
      v.kind === 'keep' ? v.why : v.kind,
    )

  it('keeps the workspace holding the assistant', () => {
    expect(keptFor(ws('wC', [idle('assistant')]))).toEqual(['the-assistant'])
  })

  it('keeps a workspace with an agent working', () => {
    expect(keptFor(ws('wC', [idle(), { name: null, lifecycle: 'working' }]))).toEqual([
      'agent-working',
    ])
  })

  it('keeps a workspace with an agent blocked', () => {
    expect(keptFor(ws('wC', [{ name: 'x', lifecycle: 'blocked' }]))).toEqual(['agent-blocked'])
  })

  it('keeps a workspace a live task owns', () => {
    const live = history({ firstNamed: old.firstNamed, live: new Set(['wC']) })
    expect(keptFor(ws('wC'), live)).toEqual(['live-task'])
  })

  it('keeps a workspace this run already logged as closed', () => {
    const closed = history({ firstNamed: old.firstNamed, closed: new Set(['wC']) })
    expect(keptFor(ws('wC'), closed)).toEqual(['closed-this-run'])
  })

  it('closes a done, idle or unclassified one whose task has ended', () => {
    const settled: WorkspaceAgent[] = [
      { name: 'a', lifecycle: 'done' },
      { name: null, lifecycle: 'unclassified' },
      idle(),
    ]
    const ended = history({ firstNamed: old.firstNamed, ended: new Set(['a']) })
    expect(keptFor(ws('wC', settled), ended)).toEqual(['close'])
    expect(keptFor(ws('wC', []))).toEqual(['close'])
  })

  /** A label is for reading. One naming the assistant is not the assistant. */
  it('does not decide anything by label', () => {
    const named: LiveWorkspace = { id: 'wC', label: 'assistant', agents: [idle()] }
    expect(keptFor(named)).toEqual(['close'])
  })
})

/**
 * 22 September, 7:03 PM: a claim closed `w02` to `w07` as 29 days old by id
 * order. herdr had minted them that afternoon, after `wZJ`, and `w0…` sorts
 * before `wZ…`. Three held agents, some of them waiting out a spent
 * five-hour window. The ids and the age below are that run's.
 */
describe('an age herdr dated itself', () => {
  const TODAY = instant(Date.UTC(2026, 8, 22, 23, 3))
  const hoursBefore = (h: number) => instant(TODAY - h * 3_600_000)
  const logs = history({ firstNamed: new Map([['wY7', hoursBefore(695)]]) })
  const done = (name: string): WorkspaceAgent => ({ name, lifecycle: 'done' })
  const sweep = (workspaces: readonly LiveWorkspace[], h: PaneHistory = logs) =>
    sweepWorkspaces(input({ now: TODAY, workspaces, history: h }))

  it('reads id order as 29 days for a workspace minted after the ids wrapped', () => {
    expect(sweep([ws('w04', [done('relay-drives-the-gpu-rows')])])).toEqual([
      expect.objectContaining({ workspace: 'w04', age: hours(695), basis: 'id-order' }),
    ])
  })

  it('never ages a workspace past the oldest terminal in it', () => {
    const minted = (id: string, name: string): LiveWorkspace => ({
      ...ws(id, [done(name)]),
      bornAt: hoursBefore(3),
    })
    const ended = history({
      firstNamed: logs.firstNamed,
      ended: new Set(['relay-drives-the-gpu-rows', 'relay-paints-the-lane-pane']),
    })
    expect(
      sweep(
        [minted('w04', 'relay-drives-the-gpu-rows'), minted('w06', 'relay-paints-the-lane-pane')],
        ended,
      ),
    ).toEqual([])
  })

  it('caps a logged age the same way, since a logged id can be reused too', () => {
    const reused = history({ firstNamed: new Map([['w04', hoursBefore(700)]]) })
    const w04: LiveWorkspace = { ...ws('w04'), bornAt: hoursBefore(3) }
    expect(sweep([w04], reused)).toEqual([])
  })

  it('keeps a younger id-keyed age, which is a true bound and only a looser one', () => {
    const young = history({ firstNamed: new Map([['wQB', hoursBefore(60)]]) })
    const wQB: LiveWorkspace = { ...ws('wQB'), bornAt: hoursBefore(80) }
    expect(sweep([wQB], young)).toEqual([
      expect.objectContaining({ kind: 'close', age: hours(60), basis: 'logged' }),
    ])
  })

  it('dates a workspace no log names by its terminal alone', () => {
    const shell: LiveWorkspace = { ...ws('w09'), bornAt: hoursBefore(50) }
    expect(sweep([shell], NO_PANE_HISTORY)).toEqual([
      expect.objectContaining({ kind: 'close', age: hours(50), basis: 'terminal' }),
    ])
  })

  it('falls back to the logs when no pane in it carries a clock', () => {
    const undated: LiveWorkspace = { ...ws('wQB'), bornAt: null }
    const logged = history({ firstNamed: new Map([['wQB', hoursBefore(60)]]) })
    expect(sweep([undated], logged)).toEqual([
      expect.objectContaining({ kind: 'close', basis: 'logged' }),
    ])
  })
})

/**
 * §5.2 makes the sentinel the only evidence a task finished, so it is the only
 * thing that frees a named agent's pane. Quiet is not: an agent waiting out a
 * provider window paints nothing and reads `idle` or `done` in herdr, exactly
 * like one that has finished.
 */
describe('a named agent whose task has not ended', () => {
  const old = history({ firstNamed: new Map([['wZZ', ago(270)]]) })
  const keptFor = (w: LiveWorkspace, h: PaneHistory = old) =>
    sweepWorkspaces(input({ workspaces: [w], history: h })).map((v) =>
      v.kind === 'keep' ? v.why : v.kind,
    )

  it('keeps a pane quiet for days whose task never resolved', () => {
    expect(keptFor(ws('wC', [idle('relay-drives-the-gpu-rows')]))).toEqual(['task-unresolved'])
  })

  it('keeps an agent waiting on a spent window, however far past the limit', () => {
    const waiting = ws('wC', [{ name: 'relay-drives-the-gpu-rows', lifecycle: 'done' }])
    const ancient = history({ firstNamed: new Map([['wZZ', ago(24 * 30)]]) })
    expect(keptFor(waiting, ancient)).toEqual(['task-unresolved'])
  })

  it('closes it once the task wrote a sentinel', () => {
    const ended = history({ firstNamed: old.firstNamed, ended: new Set(['relay-paints']) })
    expect(keptFor(ws('wC', [idle('relay-paints')]), ended)).toEqual(['close'])
  })

  it('does not hold a helper, which is not a task and writes no sentinel', () => {
    expect(keptFor(ws('wC', [idle('assistant-helper-recover')]))).toEqual(['close'])
  })

  it('does not hold an agent herdr names nothing', () => {
    expect(keptFor(ws('wC', [idle()]))).toEqual(['close'])
  })
})

const at = (h: number) => Number(ago(h))

describe('the logs, folded', () => {
  it('dates a workspace by the earliest event naming any of its panes, at any depth', () => {
    const got = paneHistoryOf(
      [
        {
          run: '2026-09-10-midnight',
          held: false,
          events: [
            { at: at(10), kind: 'task.started', task: 'a', pane: 'wRR:p1' },
            {
              at: at(200),
              kind: 'recovery.accepted',
              commands: [{ kind: 'adopt', task: 'b', pane: 'w2V:p1' }],
            },
            { at: at(30), kind: 'prompt.sent', slots: { pane: 'wRR:p2' } },
          ],
        },
        {
          run: '2026-09-11-midnight',
          held: false,
          events: [{ at: at(40), kind: 'block.ignored', task: 'c', pane: 'wRR:p1' }],
        },
      ],
      '2026-09-17-midnight',
    )
    expect(got.firstNamed).toEqual(
      new Map([
        ['wRR', ago(40)],
        ['w2V', ago(200)],
      ]),
    )
  })

  it('counts a task as live only in a run whose claim is held, or in this run', () => {
    const started = (task: string, pane: string) => ({
      at: at(60),
      kind: 'task.started',
      task,
      pane,
    })
    const got = paneHistoryOf(
      [
        { run: 'killed', held: false, events: [started('a', 'wA:p1')] },
        { run: 'held', held: true, events: [started('b', 'wB:p1')] },
        { run: 'this', held: false, events: [started('c', 'wC:p1')] },
      ],
      'this',
    )
    expect([...got.live].sort()).toEqual(['wB', 'wC'])
  })
})

describe('the logs, folded', () => {
  it('ends a live task on a sentinel, an abandon or a retirement', () => {
    const got = paneHistoryOf(
      [
        {
          run: 'this',
          held: true,
          events: [
            { at: at(9), kind: 'task.started', task: 'a', pane: 'wA:p1' },
            { at: at(9), kind: 'task.started', task: 'b', pane: 'wB:p1' },
            { at: at(9), kind: 'task.adopted', task: 'c', pane: 'wC:p1' },
            { at: at(9), kind: 'task.started', task: 'd', pane: 'wD:p1' },
            { at: at(8), kind: 'sentinel.seen', task: 'a' },
            { at: at(8), kind: 'task.abandoned', task: 'b' },
            { at: at(8), kind: 'agent.retired', task: 'c' },
          ],
        },
      ],
      'this',
    )
    expect([...got.live]).toEqual(['wD'])
  })

  it('ends a task on a sentinel file, a sentinel seen, an abandon or a retirement, in any run', () => {
    const got = paneHistoryOf(
      [
        {
          run: 'killed',
          held: false,
          events: [
            { at: at(9), kind: 'task.started', task: 'b', pane: 'wB:p1' },
            { at: at(8), kind: 'task.abandoned', task: 'b' },
            { at: at(8), kind: 'agent.retired', task: 'c' },
            { at: at(8), kind: 'sentinel.seen', task: 'd' },
            { at: at(8), kind: 'task.started', task: 'e', pane: 'wE:p1' },
          ],
        },
      ],
      'this',
      ['by-hand'],
    )
    expect([...got.ended].sort()).toEqual(['b', 'by-hand', 'c', 'd'])
  })

  it('reads workspace.closed back from this run only', () => {
    const closed = (workspace: string) => ({ at: at(1), kind: 'workspace.closed', workspace })
    const got = paneHistoryOf(
      [
        { run: 'yesterday', held: false, events: [closed('wA')] },
        { run: 'this', held: true, events: [closed('wB')] },
      ],
      'this',
    )
    expect([...got.closed]).toEqual(['wB'])
  })

  it('skips anything that is not an event', () => {
    const got = paneHistoryOf(
      [
        {
          run: 'x',
          held: true,
          events: [null, 3, [], { kind: 'task.started', pane: 'wA:p1' }],
        },
      ],
      'x',
    )
    expect(got.firstNamed.size).toBe(0)
  })
})
