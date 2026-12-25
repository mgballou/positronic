import { execFile } from 'node:child_process'
import { loadavg } from 'node:os'
import { statfs } from 'node:fs/promises'
import { readText } from '../../../packages/runtime/src/index.js'
import type { DevicePolicy, WeeklySchedule } from '../../../packages/records/src/index.js'
import type { DeviceReading } from '../../../packages/deciding/src/device-gates.js'
import { swapActivity } from './swap-activity.js'
import { windowsMemoryProbe, windowsMemoryReader } from './windows-memory.js'

export function external(argv: readonly string[], cwd: string, timeout: number): Promise<string> {
  const [program, ...args] = argv
  if (program === undefined) return Promise.reject(new Error('Empty external command'))
  return new Promise((resolve, reject) => execFile(program, args, { cwd, timeout, maxBuffer: 1024 * 1024 }, (error, stdout) => {
    if (error !== null) reject(error)
    else resolve(stdout)
  }))
}

export function gpuBusy(text: string, policy: DevicePolicy): boolean {
  try {
    const value: unknown = JSON.parse(text)
    if (value !== null && typeof value === 'object' && 'held' in value && typeof value.held === 'boolean') return value.held
  } catch { /* nvidia-smi CSV below */ }
  const lines = text.trim().split('\n').map(line => line.split(',').map(value => Number(value.trim())))
  if (!text.trim() || lines.some(parts => parts.length !== 2 || parts.some(n => !Number.isFinite(n) || n < 0))) throw new Error('Unreadable GPU probe')
  return lines.some(([memory, utilization]) => memory! >= policy.gpuMemoryBusyMB || utilization! >= policy.gpuUtilizationPct)
}

/** The reading for a row that runs on another host: this machine's memory does not hold it; disk, load and GPU still do. */
export const memoryElsewhere = (reading: DeviceReading | null): DeviceReading | null => reading === null ? null
  : { ...reading, memoryFreeGB: Number.MAX_SAFE_INTEGER, windowsMemoryFreeGB: undefined, swapPagesPerSecond: 0 }

/** Keep one swap window across all row volumes and launch-boundary rechecks. */
export function deviceReader(template: WeeklySchedule, clock = Date.now) {
  const swap = swapActivity(template.gates.swapWindowMs)
  const probe = () => windowsMemoryProbe(template.windowsMemoryExecutable, argv => external(argv, '.', template.gates.windowsMemoryTimeoutMs))
  const windows = windowsMemoryReader(template.gates, probe, undefined, clock)
  return (folder: string): Promise<DeviceReading | null> => {
    windows()
    return readDevice(folder, template, swap, windows, clock)
  }
}

/** Linux/WSL MemAvailable includes reclaimable caches; warmup and failed probes hold. */
async function readDevice(folder: string, template: WeeklySchedule, swap: ReturnType<typeof swapActivity>, windows: ReturnType<typeof windowsMemoryReader>, clock: () => number): Promise<DeviceReading | null> {
  try {
    const [mem, disk, gpu, vmstat] = await Promise.all([
      readText('/proc/meminfo'), statfs(folder), external(template.gpuProbe, folder, 10_000), readText('/proc/vmstat'),
    ])
    if (vmstat === null) return null
    const swapPagesPerSecond = swap(vmstat, clock())
    if (swapPagesPerSecond === null) return null
    const kb = (key: string): number => {
      const match = new RegExp(`^${key}:\\s+(\\d+) kB`, 'm').exec(mem ?? '')
      if (match === null) throw new Error(`Missing ${key}`)
      return Number(match[1]) * 1024 / 1e9
    }
    return { memoryFreeGB: kb('MemAvailable'), windowsMemoryFreeGB: windows(), diskFreeGB: disk.bavail * disk.bsize / 1e9,
      swapPagesPerSecond, load: loadavg()[0]!, gpuBusy: gpuBusy(gpu, template.gates) }
  } catch { return null }
}
