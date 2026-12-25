import { appendFile } from 'node:fs/promises'
import { vi } from 'vitest'

import type { HeldEventLog as Log } from '../../src/held-log.js'
import { HeldEventLog } from '../../src/held-log.js'

/** Counts each event the daemon looks at in the log it already holds, from now until the mocks are restored. */
export function countEventsLookedAt(): () => number {
  const held = Object.getOwnPropertyDescriptor(HeldEventLog.prototype, 'events')!.value as Log['events']
  let looked = 0
  vi.spyOn(HeldEventLog.prototype, 'events').mockImplementation(async function (this: Log) {
    return new Proxy(await held.call(this), {
      get(events, key, receiver) {
        if (typeof key === 'string' && /^\d+$/.test(key)) looked += 1
        return Reflect.get(events, key, receiver) as unknown
      },
    })
  })
  return () => looked
}

/** A list this long in a test holds something that grew with the log. */
const LONG = 64
const SCANS = [
  'every', 'filter', 'find', 'findIndex', 'findLast', 'findLastIndex', 'flatMap', 'forEach', 'includes', 'indexOf', 'map', 'reduce', 'some', Symbol.iterator,
] as const

/** Counts the entries of every long list that is gone through, whoever keeps it. A scan that stops early counts in full. */
function countLongLists(visit: (list: string, entries: number) => void): () => void {
  const methods = Array.prototype as unknown as Record<PropertyKey, (this: unknown[], ...args: unknown[]) => unknown>
  const restores = SCANS.map((name) => {
    const scan = methods[name]!
    methods[name] = function (...args) {
      if (this.length >= LONG) visit(`a long list, by ${String(name)}`, this.length)
      return scan.apply(this, args)
    }
    return () => { methods[name] = scan }
  })
  return () => { for (const restore of restores) restore() }
}

/** Counts the entries read from any `Map` or `Set` that is gone through. */
function countMapsAndSets(visit: (list: string) => void): () => void {
  const restores = ([['Map', new Map()], ['Set', new Set()]] as const).map(([name, empty]) => {
    const iterator = Object.getPrototypeOf(empty[Symbol.iterator]()) as { next: (this: unknown) => IteratorResult<unknown> }
    const next = iterator.next
    iterator.next = function () {
      const result = next.call(this)
      if (!result.done) visit(name)
      return result
    }
    return () => { iterator.next = next }
  })
  return () => { for (const restore of restores) restore() }
}

/**
 * Counts each entry the daemon visits in what it folded from the log, by where the entry was: a list of
 * the run state, any other long list, or a `Map` or `Set`. `visits` answers for the time since it was
 * last asked. Stop it before the test looks at a state itself.
 */
export function countFoldedVisits(): { readonly visits: () => Record<string, number>; readonly stop: () => void } {
  const replay = Object.getOwnPropertyDescriptor(HeldEventLog.prototype, 'replay')!.value as Log['replay']
  let visits: Record<string, number> = {}
  const visit = (list: string, entries = 1) => { visits[list] = (visits[list] ?? 0) + entries }
  // The projection keeps its lists from one tick to the next, so each keeps its counter too.
  const counted = new WeakMap<object, unknown>()
  const countLists = (value: unknown, name: string): unknown => {
    if (typeof value !== 'object' || value === null) return value
    const known = counted.get(value)
    if (known !== undefined) return known
    const watched = Array.isArray(value)
      ? new Proxy(name === 'signals' ? value.map((entry) => countLists(entry, name)) : value, {
        get(list, key, receiver) {
          if (typeof key === 'string' && /^\d+$/.test(key)) visit(name)
          return Reflect.get(list, key, receiver) as unknown
        },
      })
      : Object.fromEntries(Object.entries(value).map(([key, held]) => [key, countLists(held, name === '' ? key : `${name}.${key}`)]))
    counted.set(value, watched)
    return watched
  }
  const spy = vi.spyOn(HeldEventLog.prototype, 'replay').mockImplementation(async function (this: Log, seed) {
    return countLists(await replay.call(this, seed), '') as Awaited<ReturnType<Log['replay']>>
  })
  const restores = [countLongLists(visit), countMapsAndSets(visit)]
  return {
    visits: () => {
      const since = visits
      visits = {}
      return since
    },
    stop: () => { spy.mockRestore(); for (const restore of restores) restore() },
  }
}

/** A line of the log, less the `at` and `id` that `lengthenLog` gives it. */
export type Line = { readonly kind: string } & Readonly<Record<string, unknown>>

/** Makes a run's log longer by `count` lines, which change nothing in the run unless `line` says so. `line` is told the id of the line before it. */
export async function lengthenLog(
  log: Pick<Log, 'path' | 'events'>, count: number, at: number,
  line: (index: number, before: string) => Line = (index) => ({ kind: 'daemon.fault_observed', operation: 'test', message: `line ${index}` }),
): Promise<void> {
  const last = Number((await log.events()).at(-1)!.id)
  const id = (index: number) => String(last + index + 1).padStart(12, '0')
  const lines = Array.from({ length: count }, (_, index) => `${JSON.stringify({ ...line(index, id(index - 1)), at, id: id(index) })}\n`)
  await appendFile(log.path, lines.join(''))
}
