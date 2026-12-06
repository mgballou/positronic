import { release } from 'node:os'
import type { DevicePolicy } from '../../../packages/records/src/index.js'

export const windowsMemoryCommand = (executable: string): readonly string[] =>
  [executable, '-NoProfile', '-Command', '(Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory']

/** Prefer the configured WSL mount path; only spawn/resolution errors try PATH. */
export async function windowsMemoryProbe(executable: string, run: (argv: readonly string[]) => Promise<string>): Promise<string> {
  try { return await run(windowsMemoryCommand(executable)) }
  catch (error) {
    if (error !== null && typeof error === 'object' && 'code' in error &&
        ['ENOENT', 'ENOTDIR', 'EACCES'].includes(String(error.code))) return run(windowsMemoryCommand('powershell.exe'))
    throw error
  }
}

export function isWsl(kernel = release(), env: NodeJS.ProcessEnv = process.env): boolean {
  return /microsoft/i.test(kernel) || env.WSL_DISTRO_NAME !== undefined || env.WSL_INTEROP !== undefined
}

export function windowsFreeGB(text: string): number {
  const value = text.replace(/^\uFEFF/, '').trim()
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error('Unreadable Windows free physical memory')
  return Number(value) * 1024 / 1e9 // Win32_OperatingSystem reports KiB, not bytes.
}

/** Single-flight background refresh. Expired values never authorize a start. */
export function windowsMemoryReader(
  policy: DevicePolicy, probe: () => Promise<string>, enabled = isWsl(), clock = Date.now,
): () => number | null | undefined {
  let sample: { at: number; freeGB: number } | undefined
  let pending = false
  return () => {
    if (!enabled) return undefined
    const now = clock()
    if (sample !== undefined && now >= sample.at && now - sample.at < policy.windowsMemoryCacheMs) return sample.freeGB
    if (!pending) {
      pending = true
      // Never await PowerShell from the tick, including initial acquisition.
      void Promise.resolve().then(probe).then(text => {
        sample = { at: clock(), freeGB: windowsFreeGB(text) }
      }).catch(() => { sample = undefined }).finally(() => { pending = false })
    }
    return null
  }
}
