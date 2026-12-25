import { expect, it } from 'vitest'

import { eventFold } from '../src/event-fold.js'

type Item = { readonly n: number }
const items = (...numbers: number[]): Item[] => numbers.map((n) => ({ n }))

function summing() {
  const visited: number[] = []
  const sum = eventFold<Item, { total: number }>(() => ({ total: 0 }), (state, item, index) => {
    visited.push(index)
    if (item.n < 0) throw new Error('bad item')
    state.total += item.n
  })
  return { visited, sum }
}

it('reads only the events a longer array added', () => {
  const { visited, sum } = summing()
  const log = items(1, 2, 3)
  expect(sum(log).total).toBe(6)
  expect(sum(log).total).toBe(6)
  expect(sum([...log, ...items(4)]).total).toBe(10)
  expect(visited).toEqual([0, 1, 2, 3])
})

it('starts over after the file is read again, and for an earlier view of the log', () => {
  const { visited, sum } = summing()
  const log = items(1, 2, 3)
  sum(log)
  expect(sum(log.slice(0, 2)).total).toBe(3)
  expect(sum(items(1, 2, 3)).total).toBe(6)
  expect(sum([log[0]!, ...items(5, 6)]).total).toBe(12)
  expect(visited).toHaveLength(3 + 2 + 3 + 3)
})

it('keeps nothing from a fold that threw', () => {
  const { sum } = summing()
  const log = items(1, 2)
  sum(log)
  expect(() => sum([...log, ...items(3, -1)])).toThrow('bad item')
  expect(sum([...log, ...items(3)]).total).toBe(6)
})

it('answers an empty log with a fresh state', () => {
  const { sum } = summing()
  sum([]).total = 9
  expect(sum([]).total).toBe(0)
})
