import { describe, expect, it } from 'vitest'
import { CONTROL_VERBS, ControlFileSchema } from '../src/schema.js'

const origin = { kind: 'human', via: 'cli' } as const

const recovery = {
  kind: 'recovery',
  runId: 'run-1',
  promptId: 'prompt-7',
  answers: 'Resolved the issue; no daemon command was needed.',
  outcome: { kind: 'recovered', commands: [] },
}

describe('the control file contract', () => {
  it('refuses an answer to a prompt that carries no prompt id', () => {
    const withoutPromptId = Object.fromEntries(Object.entries(recovery).filter(([key]) => key !== 'promptId'))
    expect(ControlFileSchema.safeParse(recovery).success).toBe(true)
    expect(ControlFileSchema.safeParse(withoutPromptId).success).toBe(false)
    expect(ControlFileSchema.safeParse({ ...recovery, promptId: '' }).success).toBe(false)
  })

  it('keeps the five control verbs promptless while requiring a prompt id on answers', () => {
    for (const verb of ['stop', 'override-week', 'restore-week-cap', 'ground', 'unground'] as const) {
      expect(ControlFileSchema.safeParse({ kind: 'control', verb, origin, runId: 'run-1' }).success).toBe(true)
    }
    expect(ControlFileSchema.safeParse({ ...recovery, promptId: undefined }).success).toBe(false)
  })

  it('accepts each control verb, none of which answers a prompt, without a prompt id', () => {
    for (const verb of CONTROL_VERBS) {
      expect(ControlFileSchema.safeParse({ kind: 'control', verb, origin, runId: 'run-1' }).success).toBe(true)
    }
  })

  it('takes a cutoff for one run, with the instant and who set it', () => {
    const record = { kind: 'run-until', runId: 'run-1', origin, until: '2026-12-25T10:30:00.000Z' }
    expect(ControlFileSchema.safeParse(record).success).toBe(true)
    expect(ControlFileSchema.safeParse({ ...record, until: '05:30' }).success).toBe(false)
    expect(ControlFileSchema.safeParse({ ...record, runId: null }).success).toBe(false)
  })

  it('accepts only the five verbs that act', () => {
    expect(CONTROL_VERBS).toEqual(['stop', 'override-week', 'restore-week-cap', 'ground', 'unground'])
    const unknown = { kind: 'control', verb: 'hold', origin, runId: 'run-1' }
    expect(ControlFileSchema.safeParse(unknown).success).toBe(false)
  })

  it('refuses a control command that names no run', () => {
    expect(ControlFileSchema.safeParse({ kind: 'control', verb: 'stop', origin }).success).toBe(false)
  })

  it('requires queue edits to name their run', () => {
    const edits = [
      { kind: 'add', task: { id: 'task-1', budget: 1, minutes: 5, lock: null, brief: 'Work' }, origin },
      { kind: 'amend', task: 'task-1', patch: { budget: 2 }, origin },
      { kind: 'drop', task: 'task-1', why: 'No longer needed', origin },
      { kind: 'reorder', order: ['task-1'], origin },
    ]
    for (const edit of edits) expect(ControlFileSchema.safeParse(edit).success).toBe(false)
    for (const edit of edits) expect(ControlFileSchema.safeParse({ ...edit, runId: 'run-1' }).success).toBe(true)
  })

  it('refuses every documented incomplete or malformed control shape', () => {
    const malformed = [
      { kind: 'control', verb: 'hold', origin, runId: 'run-1' },
      { kind: 'control', verb: 'stop', runId: 'run-1' },
      { kind: 'control', verb: 'stop', origin, runId: '' },
      { kind: 'control', verb: 'stop', origin, runId: 'run-1', extra: true },
      { ...recovery, promptId: '' },
      { ...recovery, promptId: undefined },
    ]

    for (const value of malformed) expect(ControlFileSchema.safeParse(value).success).toBe(false)
  })
})

describe('a hold-until answer', () => {
  const hold = (at: unknown) => ({
    ...recovery,
    outcome: { kind: 'recovered', commands: [{ kind: 'hold-until', at, why: 'window-full' }] },
  })

  it('reads the epoch milliseconds the recovery prompt asks for', () => {
    expect(ControlFileSchema.safeParse(hold(1787461650000)).success).toBe(true)
    expect(ControlFileSchema.safeParse(hold(0)).success).toBe(true)
  })

  it('reads an ISO instant that names its zone', () => {
    expect(ControlFileSchema.safeParse(hold('2026-09-20T03:00:00Z')).success).toBe(true)
    expect(ControlFileSchema.safeParse(hold('2026-09-20T03:00:00+02:00')).success).toBe(true)
  })

  it('refuses an instant with no time or no zone, a word, and a number that is not a whole epoch', () => {
    for (const at of ['5', 'Saturday 5', '2026-09-20', '2026-09-20T03:00:00', '', -1, 1.5, Number.NaN, null]) {
      expect(ControlFileSchema.safeParse(hold(at)).success, JSON.stringify(at)).toBe(false)
    }
  })
})
