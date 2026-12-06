/** Pure device policy. GB means decimal gigabytes, matching the config keys. */
export type DeviceReading = {
  memoryFreeGB: number; diskFreeGB: number; swapPagesPerSecond: number; load: number; gpuBusy: boolean
  /** Omitted outside WSL; null means the required host probe is pending/unreadable. */
  windowsMemoryFreeGB?: number | null | undefined
}
export type GatePolicy = {
  gpuWaitMs: number; memoryFreeGB: number; windowsMemoryFreeGB: number; memoryIdleWaitMs: number; diskFreeGB: number
  loadHigh: number; loadHighMs: number; swapPagesPerSecond: number; pressureRecheckMs: number; readingWaitMs: number
}
export type GateTimers = { idleMemory?: number | undefined; load?: number | undefined; pressure?: number | undefined; unreadable?: number | undefined; gpu: Record<string, number> }
export type GateVerdict = { kind: 'start' | 'wait' | 'skip' | 'stop' | 'offload'; reason: string; until: number }
export type GateInput = {
  now: number; end: number; row: string; gpu: boolean; running: number; runningGpu: boolean
  reading: DeviceReading | null; policy: GatePolicy; timers: GateTimers
}

/** Timers are owned by one run and persisted by the host after every decision. */
export function deviceGate(input: GateInput): { timers: GateTimers; verdict: GateVerdict } {
  const timers = { ...input.timers, gpu: { ...input.timers.gpu } }
  const i = { ...input, timers }
  const verdict = gate(i)
  return { timers, verdict }
}

function gate(i: GateInput): GateVerdict {
  const { now, end, reading: r, policy: p, timers: t } = i
  const result = (kind: GateVerdict['kind'], reason: string, until = end): GateVerdict => ({ kind, reason, until: Math.min(until, end) })
  const unavailable = (reason: string): GateVerdict => {
    t.unreadable ??= now
    const until = t.unreadable + p.readingWaitMs
    return result(now >= until ? 'stop' : 'wait', reason, until)
  }
  if (now >= end) return result('stop', 'window-ended')
  if (r === null || ![r.memoryFreeGB, r.diskFreeGB, r.swapPagesPerSecond, r.load].every(n => Number.isFinite(n) && n >= 0)) {
    return unavailable('device-reading-unavailable')
  }
  if (r.diskFreeGB < p.diskFreeGB) return result('offload', 'disk-low', now)
  const windows = r.windowsMemoryFreeGB
  if (windows === null || (windows !== undefined && (!Number.isFinite(windows) || windows < 0))) return unavailable('windows-memory-unavailable')
  delete t.unreadable
  const windowsLow = windows !== undefined && windows < p.windowsMemoryFreeGB
  const memoryLow = r.memoryFreeGB < p.memoryFreeGB || windowsLow
  // Sample all sustained conditions, even while a higher priority gate holds.
  if (r.load >= p.loadHigh) t.load ??= now
  else delete t.load
  if (memoryLow && i.running === 0) t.idleMemory ??= now
  else delete t.idleMemory
  const swapping = r.swapPagesPerSecond > p.swapPagesPerSecond
  const pressure = swapping || (t.load !== undefined && now - t.load >= p.loadHighMs)
  if (pressure) t.pressure ??= now
  else delete t.pressure
  if (memoryLow) {
    const until = i.running > 0 ? end : t.idleMemory! + p.memoryIdleWaitMs
    const reason = i.running > 0 ? 'memory-await-agent-finish' : 'memory-low-no-agents'
    return result(now >= until ? 'stop' : 'wait', windowsLow ? `windows-${reason}` : reason, until)
  }
  if (pressure) {
    if (now >= t.pressure! + p.pressureRecheckMs) t.pressure = now
    return result('wait', swapping ? 'swap-active' : 'sustained-high-load', t.pressure! + p.pressureRecheckMs)
  }
  if (i.gpu && (r.gpuBusy || i.runningGpu)) {
    t.gpu[i.row] ??= now
    const until = t.gpu[i.row]! + p.gpuWaitMs
    return result(now >= until ? 'skip' : 'wait', 'gpu-busy', now >= until ? end : until)
  }
  delete t.gpu[i.row]
  return result('start', 'healthy')
}
