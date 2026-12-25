import { expect, it } from 'vitest'

import { addedTo, eventFold, keptAnswer } from '../src/event-fold.js'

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

it('adds to a kept set for one caller alone', () => {
  const kept = new Set(['old'])
  const mine = addedTo(kept)
  mine.add('new')
  expect(['old', 'new', 'other'].map((name) => mine.has(name))).toEqual([true, true, false])
  expect(addedTo(kept).has('new')).toBe(false)
  expect([...kept]).toEqual(['old'])
})

it('asks again only for another list or other figures', () => {
  let asked = 0
  const above = keptAnswer((list: readonly Item[], low, high) => {
    asked += 1
    return list.filter((item) => item.n > low! && item.n < high!).length
  })
  const list = items(1, 2, 3, 4)
  expect([above(list, 1, 9), above(list, 1, 9)]).toEqual([3, 3])
  expect(asked).toBe(1)
  expect(above(list, 1, 4)).toBe(2)
  expect(above(list, 1, 9)).toBe(3)
  expect(above([...list, ...items(5)], 1, 9)).toBe(4)
  expect(asked).toBe(4)
})
