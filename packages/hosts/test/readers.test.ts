import { describe, expect, it } from 'vitest'

import { MEMORY_SECTION, meminfoFreeMiB, memoryPressureFreeMiB, memoryScript, pressureLevel, readMemory, vmStatFreeMiB } from '../src/index.js'
import { meminfo, memoryPressure, vmStat } from './fixtures.js'

const mac = (vm: string, pressure: string, level: string): string => [vm, pressure, level].join(`${MEMORY_SECTION}\n`)

describe('macOS reader', () => {
  it('counts free, inactive and speculative pages', () => {
    expect(vmStatFreeMiB(vmStat(8192))).toBe(8192)
  })

  it('reads the free share of memory_pressure', () => {
    expect(memoryPressureFreeMiB(memoryPressure(50))).toBe(8192)
  })

  it('takes the lower figure when the two disagree', () => {
    expect(readMemory('macos', mac(vmStat(8192), memoryPressure(25), '1\n'))).toEqual({ kind: 'ok', freeMiB: 4096 })
    expect(readMemory('macos', mac(vmStat(2048), memoryPressure(75), '1\n'))).toEqual({ kind: 'ok', freeMiB: 2048 })
  })

  it.each([['2\n', 'warn'], ['4\n', 'critical']])('refuses at level %s', (level, name) => {
    expect(readMemory('macos', mac(vmStat(8192), memoryPressure(60), level))).toEqual({ kind: 'pressure', freeMiB: 8192, level: name })
  })

  it.each([
    ['empty output', ''],
    ['no vm_stat', mac('', memoryPressure(50), '1\n')],
    ['vm_stat missing a line', mac(vmStat(8192).replace(/^Pages inactive.*$/m, ''), memoryPressure(50), '1\n')],
    ['no page size', mac(vmStat(8192).replace('page size of 16384 bytes', ''), memoryPressure(50), '1\n')],
    ['malformed memory_pressure', mac(vmStat(8192), 'memory_pressure: command not found\n', '1\n')],
    ['an impossible percentage', mac(vmStat(8192), memoryPressure(400), '1\n')],
    ['no level', mac(vmStat(8192), memoryPressure(50), '')],
    ['an unknown level', mac(vmStat(8192), memoryPressure(50), '7\n')],
  ])('reads %s as unreadable, never as plenty', (_name, output) => {
    expect(readMemory('macos', output)).toEqual({ kind: 'unreadable' })
  })

  it('names the three levels', () => {
    expect(['1', '2', '4', 'x'].map(pressureLevel)).toEqual(['normal', 'warn', 'critical', null])
  })
})

describe('Linux reader', () => {
  it('reads MemAvailable', () => {
    expect(meminfoFreeMiB(meminfo(5000))).toBe(5000)
    expect(readMemory('linux', meminfo(5000))).toEqual({ kind: 'ok', freeMiB: 5000 })
  })

  it.each(['', 'MemFree: 100 kB\n', 'MemAvailable: lots\n'])('reads %j as unreadable', (output) => {
    expect(readMemory('linux', output)).toEqual({ kind: 'unreadable' })
  })

  it('asks each OS for its own text', () => {
    expect(memoryScript('linux')).toBe('cat /proc/meminfo')
    expect(memoryScript('macos')).toContain('vm_stat')
    expect(memoryScript('macos')).toContain('memory_pressure -Q')
  })
})
