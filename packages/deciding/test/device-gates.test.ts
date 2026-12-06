import { expect, it } from 'vitest'
import { deviceGate } from '../src/device-gates.js'
import type { DeviceReading, GateInput } from '../src/device-gates.js'
import { DevicePolicySchema } from '../../records/src/scheduler-policy.js'

const healthy: DeviceReading = { memoryFreeGB: 6, diskFreeGB: 100, swapPagesPerSecond: 0, load: 1, gpuBusy: false }
const input = (patch: Partial<GateInput> = {}): GateInput => ({ now: 0, end: 8 * 3600_000, row: 'gpu-row', gpu: false,
  running: 0, runningGpu: false, reading: healthy, policy: DevicePolicySchema.parse({}), timers: { gpu: {} }, ...patch })

it('admits healthy devices at the exact memory and disk thresholds', () => {
  expect(deviceGate(input({ reading: { ...healthy, memoryFreeGB: 2, diskFreeGB: 40 } })).verdict.kind).toBe('start')
})

it('waits for a GPU for exactly thirty minutes, then skips; clears after recovery', () => {
  const blocked = input({ gpu: true, reading: { ...healthy, gpuBusy: true } })
  const first = deviceGate(blocked)
  expect(first.verdict).toMatchObject({ kind: 'wait', until: 1800_000 })
  expect(deviceGate({ ...blocked, now: 1799_999, timers: first.timers }).verdict.kind).toBe('wait')
  expect(deviceGate({ ...blocked, now: 1800_000, timers: first.timers }).verdict.kind).toBe('skip')
  const recovered = deviceGate({ ...blocked, now: 1800_001, reading: healthy, timers: first.timers })
  expect(recovered.verdict.kind).toBe('start')
  expect(recovered.timers.gpu).toEqual({})
  expect(deviceGate(input({ gpu: true, runningGpu: true })).verdict.kind).toBe('wait')
  expect(deviceGate(input({ gpu: false, runningGpu: true })).verdict.kind).toBe('start')
})

it('holds low memory until an agent finishes, then bounds an idle shortage at ten minutes', () => {
  const blocked = input({ reading: { ...healthy, memoryFreeGB: 1.99 }, running: 1 })
  const first = deviceGate(blocked)
  expect(first.verdict).toMatchObject({ kind: 'wait', reason: 'memory-await-agent-finish', until: blocked.end })
  const idle = deviceGate({ ...blocked, running: 0, now: 5000, timers: first.timers })
  expect(idle.verdict).toMatchObject({ kind: 'wait', until: 605000 })
  expect(deviceGate({ ...blocked, running: 0, now: 604999, timers: idle.timers }).verdict.kind).toBe('wait')
  expect(deviceGate({ ...blocked, running: 0, now: 605000, timers: idle.timers }).verdict.kind).toBe('stop')
  expect(deviceGate({ ...blocked, reading: healthy, now: 605000, timers: idle.timers }).timers.idleMemory).toBeUndefined()
})

it('stops for disk offload immediately even with work running', () => {
  expect(deviceGate(input({ running: 3, reading: { ...healthy, diskFreeGB: 39.99 } })).verdict).toMatchObject({ kind: 'offload', until: 0 })
})

it('holds the measured Windows shortage even with plenty of WSL RAM; stops only after ten idle minutes', () => {
  const blocked = input({ reading: { ...healthy, windowsMemoryFreeGB: 364 * 1024 ** 2 / 1e9 }, running: 1 })
  const busy = deviceGate(blocked)
  expect(busy.verdict).toMatchObject({ kind: 'wait', reason: 'windows-memory-await-agent-finish', until: blocked.end })
  expect(deviceGate({ ...blocked, now: 1200000, timers: busy.timers }).verdict.kind).toBe('wait')
  const idle = deviceGate({ ...blocked, now: 1200001, running: 0, timers: busy.timers })
  expect(idle.verdict).toMatchObject({ kind: 'wait', reason: 'windows-memory-low-no-agents', until: 1800001 })
  expect(deviceGate({ ...blocked, now: 1800000, running: 0, timers: idle.timers }).verdict.kind).toBe('wait')
  expect(deviceGate({ ...blocked, now: 1800001, running: 0, timers: idle.timers }).verdict.kind).toBe('stop')
  const recovered = deviceGate({ ...blocked, reading: { ...healthy, windowsMemoryFreeGB: 1.5 }, now: 1800001, timers: idle.timers })
  expect(recovered.verdict.kind).toBe('start')
  expect(recovered.timers.idleMemory).toBeUndefined()
  expect(deviceGate({ ...blocked, policy: { ...blocked.policy, windowsMemoryFreeGB: 0.3 } }).verdict.kind).toBe('start')
})

it('bounds missing Windows readings, clips low-host waits to the cutoff and still offloads an already-low disk', () => {
  for (const windowsMemoryFreeGB of [null, NaN, -1, Infinity]) {
    const blocked = input({ reading: { ...healthy, windowsMemoryFreeGB } })
    const first = deviceGate(blocked)
    expect(first.verdict).toMatchObject({ kind: 'wait', reason: 'windows-memory-unavailable', until: 60000 })
    expect(deviceGate({ ...blocked, now: 60000, timers: first.timers }).verdict.kind).toBe('stop')
    expect(deviceGate({ ...blocked, reading: { ...healthy, windowsMemoryFreeGB: 2 }, timers: first.timers }).verdict.kind).toBe('start')
    expect(deviceGate({ ...blocked, reading: { ...healthy, windowsMemoryFreeGB, diskFreeGB: 39 } }).verdict.kind).toBe('offload')
  }
  expect(deviceGate(input({ end: 100, reading: { ...healthy, windowsMemoryFreeGB: 1 } })).verdict).toMatchObject({ kind: 'wait', until: 100 })
  expect(deviceGate(input({ reading: { ...healthy, windowsMemoryFreeGB: 2, memoryFreeGB: 1 } })).verdict.reason).toBe('memory-low-no-agents')
})

it('holds active swap without stopping after ten minutes and clears on a quiet activity window', () => {
  const blocked = input({ reading: { ...healthy, swapPagesPerSecond: 0.001 } })
  const first = deviceGate(blocked)
  expect(first.verdict).toMatchObject({ kind: 'wait', reason: 'swap-active', until: 60000 })
  for (const now of [60000, 600000, 1200000]) {
    const held = deviceGate({ ...blocked, now, timers: first.timers })
    expect(held.verdict).toMatchObject({ kind: 'wait', until: now + 60000 })
    expect(deviceGate({ ...blocked, now, reading: healthy, timers: held.timers }).verdict.kind).toBe('start')
  }
  expect(deviceGate({ ...blocked, policy: { ...blocked.policy, swapPagesPerSecond: 1 } }).verdict.kind).toBe('start')
})

it('requires ten continuous high-load minutes, then rechecks a hold without stopping', () => {
  const blocked = input({ reading: { ...healthy, load: 8 } })
  const first = deviceGate(blocked)
  expect(first.verdict.kind).toBe('start')
  const sustained = deviceGate({ ...blocked, now: 600000, timers: first.timers })
  expect(sustained.verdict).toMatchObject({ kind: 'wait', reason: 'sustained-high-load', until: 660000 })
  expect(deviceGate({ ...blocked, now: 1200000, timers: sustained.timers }).verdict).toMatchObject({ kind: 'wait', until: 1260000 })
  expect(deviceGate({ ...blocked, now: 1200000, reading: healthy, timers: sustained.timers }).verdict.kind).toBe('start')
})

it('resets interrupted high load and bounds missing or invalid health readings', () => {
  const first = deviceGate(input({ reading: { ...healthy, load: 20 } }))
  const reset = deviceGate(input({ now: 599999, timers: first.timers }))
  expect(reset.timers.load).toBeUndefined()
  const missing = deviceGate(input({ reading: null }))
  expect(missing.verdict).toMatchObject({ kind: 'wait', until: 60000 })
  expect(deviceGate(input({ reading: null, now: 60000, timers: missing.timers })).verdict.kind).toBe('stop')
  expect(deviceGate(input({ reading: { ...healthy, load: NaN } })).verdict.kind).toBe('wait')
})

it('clips every wait to the run end, and ends instead of starting at the cutoff', () => {
  const first = deviceGate(input({ end: 100, gpu: true, runningGpu: true }))
  expect(first.verdict.until).toBe(100)
  expect(deviceGate(input({ end: 100, reading: { ...healthy, swapPagesPerSecond: 1 } })).verdict).toMatchObject({ kind: 'wait', until: 100 })
  expect(deviceGate(input({ now: 100, end: 100 })).verdict.reason).toBe('window-ended')
})
