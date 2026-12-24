import { expect, it } from 'vitest'

import { codexModelsReader } from '../src/codex-models.js'

const model = (name: string, ...efforts: readonly string[]) =>
  ({ id: name, model: name, supportedReasoningEfforts: efforts.map((reasoningEffort) => ({ reasoningEffort, description: '' })) })

it('reads every page of the list once and keeps it between ticks', async () => {
  const asked: (string | null)[] = []
  const read = codexModelsReader({
    now: () => 1_000,
    ask: async (cursor) => {
      asked.push(cursor)
      return cursor === null ? { data: [model('GPT-6.3-Astra', 'low', 'persistent')], nextCursor: 'more' } : { data: [{ ...model('gpt-5.5', 'low'), id: 'picker-id', isDefault: true }], nextCursor: null }
    },
  })
  const [first, second] = await Promise.all([read(), read()])
  expect(first).toEqual({
    defaultModel: 'gpt-5.5',
    effortsByName: new Map([['gpt-6.3-astra', ['low', 'persistent']], ['picker-id', ['low']], ['gpt-5.5', ['low']]]),
  })
  expect(second).toBe(first)
  expect(asked).toEqual([null, 'more'])
})

it('asks again a minute after a failure, and keeps the last list through a later one', async () => {
  let now = 0
  let answer: unknown = {}
  let asks = 0
  const read = codexModelsReader({ now: () => now, ask: async () => { asks += 1; if (answer === null) throw new Error('gone'); return answer } })
  expect(await read()).toBeNull()
  answer = { data: [model('gpt-5.5', 'low')] }
  expect(await read()).toBeNull()
  now = 60_000
  expect((await read())?.effortsByName.get('gpt-5.5')).toEqual(['low'])
  answer = null
  now += 10 * 60_000
  expect((await read())?.effortsByName.get('gpt-5.5')).toEqual(['low'])
  expect(asks).toBe(3)
})
