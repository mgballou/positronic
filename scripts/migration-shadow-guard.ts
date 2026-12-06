import assert from 'node:assert/strict'
import { join } from 'node:path'

import { applyEdit, dollars, mins, queueView, taskId } from '../packages/deciding/src/index.js'
import { readText, repository } from '../packages/runtime/src/index.js'
import { hashes, replayLog } from '../apps/cli/src/adoption-safety.js'

import type { Scenario } from './migration-shadow-fixture.js'
import { runName } from './migration-shadow-fixture.js'

export { hashes }

export async function rowEvidence(p: Scenario) {
  const queue = await repository('laneQueue').read(join(p.instance, 'queue.json'))
  assert(queue !== null)
  assert.equal(new Set(queue.rows.map(row => row.id)).size, queue.rows.length, 'row ids must be unique')
  const raw = await readText(join(p.state, 'runs', runName, 'log.jsonl'))
  assert(raw !== null && raw.endsWith('\n'), 'log must contain only committed lines')
  const state = replayLog(raw)
  const rows = queueView(state)
  assert.deepEqual(rows.map(row => row.task), queue.rows.map(row => ({ ...row, minutes: mins(row.minutes) })),
    'queue/log definitions must preserve ids, targets, budgets and dependencies')
  const actual = rows.map(row => ({
    id: row.task.id, kind: row.kind, completion: row.kind === 'resolved' ? row.completion.kind : null,
  })).sort((a, b) => a.id.localeCompare(b.id))
  assert.deepEqual(actual, [
    { id: 'abandoned-row', kind: 'resolved', completion: 'abandoned' },
    { id: 'completed-row', kind: 'resolved', completion: 'finished' },
    { id: 'pending-row', kind: 'pending', completion: null },
  ], 'row status mismatch: completed/abandoned/pending must reconcile')
  assert.deepEqual(queue.rows.map(row => row.id).sort(), actual.map(row => row.id), 'queue/log row inventory mismatch')
  const sentinel = await repository('sentinel').read(join(p.state, 'sentinels/completed-row.json'))
  assert.equal(sentinel?.status, 'done', 'completion record must remain done')
  // Exercise the real queue edit gate after replay, without starting a daemon.
  const duplicate = applyEdit(rows, {
    kind: 'add', task: rows.find(row => row.task.id === 'completed-row')!.task, origin: { kind: 'human', via: 'cli' },
  })
  assert.equal(duplicate.kind, 'rejected', 'a completed id must not be admitted twice')
  const amend = applyEdit(rows, {
    kind: 'amend', task: taskId('completed-row'), patch: { budget: dollars(2) }, origin: { kind: 'human', via: 'cli' },
  })
  assert.deepEqual(amend, { kind: 'rejected', why: 'already-resolved', detail: 'completed-row' })
  return { rows: actual, duplicate, amend, eventCount: raw.trim().split('\n').length }
}

export async function reconcile(p: Scenario, baseline: Record<string, string>) {
  const source = await hashes(p.source)
  assert.deepEqual(source, baseline, 'source inventory/hash mismatch')
  assert.deepEqual(await hashes(p.backup), baseline, 'backup inventory/hash mismatch')
  const instance = await hashes(p.instance)
  const marker = instance['.positronic-version']
  assert(marker !== undefined, 'adoption release marker missing')
  delete instance['.positronic-version']
  assert.deepEqual(instance, baseline, 'instance inventory/hash mismatch')
  const expectedState = Object.fromEntries(Object.entries(baseline)
    .filter(([path]) => path.startsWith('var/')).map(([path, hash]) => [path.slice(4), hash]))
  assert.deepEqual(await hashes(p.state), expectedState, 'state inventory/hash mismatch')
  const rows = await rowEvidence(p)
  return { files: Object.keys(baseline).length, source, instance: { ...instance, '.positronic-version': marker }, state: expectedState, ...rows }
}
