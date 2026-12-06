import { expect, it } from 'vitest'
import { swapActivity } from '../src/swap-activity.js'

const vmstat = (input: number, output: number): string => `pswpin ${input}\npswpout ${output}\n`

it('measures page-in plus page-out rate over the configured window and caches only that window', () => {
  const read = swapActivity(10_000)
  expect(read(vmstat(1000, 2000), 0)).toBeNull()
  expect(read(vmstat(1005, 2005), 9999)).toBeNull()
  expect(read(vmstat(1010, 2010), 10_000)).toBe(2)
  expect(read(vmstat(1010, 2010), 11_000)).toBe(2)
  expect(read(vmstat(1010, 2010), 20_000)).toBe(0)
})

it('ignores historical resident swap and bounds a burst with the next quiet window', () => {
  const read = swapActivity(1000)
  const stale = `${vmstat(1000000, 2000000)}SwapUsed: 1024000 kB\n`
  expect(read(stale, 0)).toBeNull()
  expect(read(stale, 1000)).toBe(0)
  expect(read(vmstat(1000001, 2000000), 2000)).toBe(1)
  expect(read(vmstat(1000001, 2000000), 3000)).toBe(0)
})

it('requires a fresh window after a counter or clock reset, and refuses unreadable counters', () => {
  const read = swapActivity(1000)
  read(vmstat(10, 10), 1000)
  expect(read(vmstat(20, 20), 2000)).toBe(20)
  expect(read(vmstat(1, 1), 3000)).toBeNull()
  expect(read(vmstat(1, 1), 4000)).toBe(0)
  expect(read(vmstat(1, 1), 0)).toBeNull()
  expect(() => read('pswpin 1\n', 1000)).toThrow('pswpout')
})
