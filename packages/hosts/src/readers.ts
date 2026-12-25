import type { MemoryReading } from './placement.js'

const MIB = 1024 * 1024

/** `MemAvailable` from `/proc/meminfo`, in MiB; null when the text does not carry it. */
export function meminfoFreeMiB(text: string): number | null {
  const match = /^MemAvailable:\s+(\d+) kB$/m.exec(text)
  return match === null ? null : Math.floor(Number(match[1]) / 1024)
}

/** Free, inactive and speculative pages from `vm_stat`, in MiB; null when any part is missing. */
export function vmStatFreeMiB(text: string): number | null {
  const size = /page size of (\d+) bytes/.exec(text)
  const pages = ['free', 'inactive', 'speculative'].map((kind) =>
    new RegExp(`^Pages ${kind}:\\s+(\\d+)\\.?\\s*$`, 'm').exec(text))
  if (size === null || pages.some((match) => match === null)) return null
  const total = pages.reduce((sum, match) => sum + Number(match![1]), 0)
  return Math.floor(total * Number(size[1]) / MIB)
}

/** The system-wide free share `memory_pressure -Q` prints, as MiB of the machine's memory. */
export function memoryPressureFreeMiB(text: string): number | null {
  const total = /^The system has (\d+)/m.exec(text)
  const percent = /^System-wide memory free percentage:\s+(\d+)%/m.exec(text)
  if (total === null || percent === null || Number(percent[1]) > 100) return null
  return Math.floor(Number(total[1]) * Number(percent[1]) / 100 / MIB)
}

/** The kernel's own pressure level, `kern.memorystatus_vm_pressure_level`: 1, 2 or 4. */
export function pressureLevel(text: string): 'normal' | 'warn' | 'critical' | null {
  switch (text.trim()) {
    case '1': return 'normal'
    case '2': return 'warn'
    case '4': return 'critical'
    default: return null
  }
}

const SECTION = '--- positronic-section ---'

/** The command that gathers a host's memory text, run on that host. */
export const memoryScript = (os: 'linux' | 'macos'): string => os === 'linux'
  ? 'cat /proc/meminfo'
  : `vm_stat; echo '${SECTION}'; memory_pressure -Q; echo '${SECTION}'; sysctl -n kern.memorystatus_vm_pressure_level`

/**
 * Turn that command's output into a reading. On macOS the lower of the two
 * figures counts, and a warn or critical level refuses whatever the figures say.
 * Anything unparsed is `unreadable`, never plenty.
 */
export function readMemory(os: 'linux' | 'macos', output: string): MemoryReading {
  if (os === 'linux') {
    const freeMiB = meminfoFreeMiB(output)
    return freeMiB === null ? { kind: 'unreadable' } : { kind: 'ok', freeMiB }
  }
  const [vm = '', pressure = '', level = ''] = output.split(SECTION)
  const figures = [vmStatFreeMiB(vm), memoryPressureFreeMiB(pressure)]
  const severity = pressureLevel(level)
  if (severity === null || figures.some((figure) => figure === null)) return { kind: 'unreadable' }
  const freeMiB = Math.min(...figures as number[])
  return severity === 'normal' ? { kind: 'ok', freeMiB } : { kind: 'pressure', freeMiB, level: severity }
}

export const MEMORY_SECTION = SECTION
