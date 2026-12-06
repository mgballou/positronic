import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { replaySupervision } from '../src/supervise.js'

const fixture = (name: string) => readFile(join(import.meta.dirname, 'fixtures/supervise', name), 'utf8')

const expectStallStages = async (name: string, signal: string) => {
  const result = replaySupervision(await fixture(name), { level: 'normal' })

  expect(result.code).toBe(1)
  expect(result.stages.map(({ kind }) => kind)).toEqual(['status-check', 'approach-change', 'task.stuck'])
  for (const stage of result.stages) expect(stage.signal).toContain(signal)
  expect(result.stdout).toContain(`status-check: ${signal}`)
  expect(result.stdout).toContain(`approach-change: ${signal}`)
  expect(result.stdout).toContain(`task.stuck: ${signal}`)
  expect(result.stdout.endsWith('stuck\n')).toBe(true)
}

test('same-action replay prints each recovery stage and ends stuck', async () => {
  await expectStallStages('same-action.jsonl', 'same-action')
})

test('same-error replay prints each recovery stage and ends stuck', async () => {
  await expectStallStages('busy-loop.jsonl', 'same-error')
})

test('old-state replay prints each recovery stage and ends stuck', async () => {
  await expectStallStages('old-state.jsonl', 'old-state')
})

test('same-check replay prints each recovery stage and ends stuck', async () => {
  await expectStallStages('same-check.jsonl', 'same-check')
})

test('flat-screenshot replay prints each recovery stage and ends stuck', async () => {
  await expectStallStages('flat-screenshot.jsonl', 'flat-screenshot')
})

test('no-progress-window replay prints each recovery stage and ends stuck', async () => {
  await expectStallStages('no-progress-window.jsonl', 'no-progress-window')
})
