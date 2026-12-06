import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { replaySupervision } from '../src/supervise.js'

const fixture = (name: string) => readFile(join(import.meta.dirname, 'fixtures/supervise', name), 'utf8')

test('busy-loop replay reaches task.stuck and prints each recovery stage with its signal', async () => {
  const result = replaySupervision(await fixture('busy-loop.jsonl'), { level: 'normal', stepUpChain: ['stronger-model'] })
  expect(result.code).toBe(1)
  expect(result.stages.map(({ kind }) => kind)).toEqual(['status-check', 'approach-change', 'model-step-up', 'task.stuck'])
  expect(result.stdout).toContain('status-check: same-error')
  expect(result.stdout).toContain('approach-change: same-error')
  expect(result.stdout).toContain('model-step-up: same-error')
  expect(result.stdout).toContain('task.stuck: same-error')
})

test('a moving row past planned minutes continues', async () => {
  const result = replaySupervision(await fixture('moving-past-minutes.jsonl'), { level: 'normal' })
  expect(result.code).toBe(0)
  expect(result.stdout).toContain('continuing')
})

test('careful and deep stop at the stages their thresholds and step-up allowances permit', async () => {
  const replay = await fixture('same-action.jsonl')
  expect(replaySupervision(replay, { level: 'careful' }).stages.map(({ kind }) => kind)).toEqual(['status-check', 'approach-change', 'task.stuck'])
  expect(replaySupervision(replay, { level: 'deep', stepUpChain: ['model-a', 'model-b'] }).stages.map(({ kind }) => kind)).toEqual(['status-check', 'approach-change', 'model-step-up', 'model-step-up', 'task.stuck'])
})

test('a prepaid row keeps its dollar ceiling', async () => {
  const result = replaySupervision(await fixture('prepaid-moving-over-ceiling.jsonl'), { level: 'deep', prepaid: true, rowDollarCeiling: 10 })
  expect(result.code).toBe(1)
  expect(result.stdout).toContain('prepaid-row-ceiling')
})

test('malformed JSONL is refused with its line number', () => {
  expect(() => replaySupervision('{"toolCalls":0,"actions":[],"errors":[],"commits":[],"diff":[],"outputs":[]}\nnot json\n', { level: 'normal' })).toThrow('line 2')
})
