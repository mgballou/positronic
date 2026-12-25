import { join } from 'node:path'

import type { Line } from './log-reads.js'
import { lengthenLog } from './log-reads.js'

const emitted = (source: string, kind: string, payload: Readonly<Record<string, unknown>>): Line =>
  ({ kind: 'source.emitted', event: { source, at: 0, kind, payload } })
const received = (path: string): Line => ({ kind: 'control.received', path, what: 'add', origin: { kind: 'schedule' }, causedBy: null })

/**
 * One round of lines that each leave something in what the daemon folds from the log. A round ends as it
 * began: its files are gone again, its faults cleared and its control files answered. `working` is the
 * row that runs.
 */
const ROUND: readonly ((round: number, before: string, folder: string) => Line)[] = [
  (_round, _before, folder) => emitted('path', 'file-appeared', { path: join(folder, 'gate') }),
  (_round, _before, folder) => emitted('path', 'file-removed', { path: join(folder, 'gate') }),
  (_round, _before, folder) => emitted('watch', 'file-appeared', { path: join(folder, 'watched', 'note') }),
  (_round, _before, folder) => emitted('watch', 'file-removed', { path: join(folder, 'watched', 'note') }),
  (round) => emitted('meter', 'reading', { round }),
  (round) => ({ kind: 'signal.seen', task: 'working', signal: { kind: 'pane-painted', at: round } }),
  () => ({ kind: 'week.read', percent: 10, from: 'p:working' }),
  () => ({ kind: 'calibration.sampled', percentSpent: 5, dollarsSpent: 2 }),
  () => ({ kind: 'cost.measured', task: 'working', spend: { kind: 'measured', from: 'pane', dollars: 0.1, at: 0 } }),
  () => ({ kind: 'commit.unsigned', task: 'working', message: 'The signing agent did not answer.' }),
  () => ({ kind: 'routing.resolved', task: 'finished-long-ago', workKind: 'code', model: 'opus', effort: 'high', source: 'row' }),
  () => ({ kind: 'prompt.undelivered', prompt: 'recover-unknown-state', to: 'nova', why: 'busy' }),
  (round) => ({ kind: 'queue.rowRefused', row: `refused-${round}`, why: 'no brief', origin: { kind: 'schedule' }, causedBy: null }),
  () => ({ kind: 'prompt.sent', prompt: 'queue-refused', to: 'nova', origin: { kind: 'schedule' }, causedBy: null }),
  () => ({ kind: 'fault.raised', fault: { kind: 'sentinel-unreadable', task: 'finished-long-ago', detail: 'not JSON' } }),
  () => ({ kind: 'fault.raised', fault: { kind: 'control-malformed', path: '/scratch/control/bad.json', detail: 'not JSON' } }),
  () => ({ kind: 'fault.cleared', why: 'The file was replaced.' }),
  (round) => received(`/scratch/control/${round}-refused.json`),
  (round, before) => ({
    kind: 'control.rejected', path: `/scratch/control/${round}-refused.json`, detail: 'not JSON', origin: { kind: 'schedule' }, causedBy: before,
  }),
  (round) => received(`/scratch/control/${round}-drop.json`),
  (_round, before) => ({
    kind: 'queue.edited', edit: { kind: 'drop', task: 'nothing', why: 'not wanted' }, outcome: { kind: 'rejected', why: 'unknown-task' },
    origin: { kind: 'schedule' }, causedBy: before,
  }),
]

/** Of these lines in a round, how many a source sent. */
export const SIGNALS_A_ROUND = 5

/** Makes a run's log longer by `rounds` rounds of lines that the daemon folds. */
export const lengthenByRounds = (log: Parameters<typeof lengthenLog>[0], rounds: number, at: number, folder: string): Promise<void> =>
  lengthenLog(log, rounds * ROUND.length, at, (index, before) => ROUND[index % ROUND.length]!(Math.floor(index / ROUND.length), before, folder))
