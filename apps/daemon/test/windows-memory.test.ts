import { setImmediate } from 'node:timers/promises'
import { expect, it, vi } from 'vitest'
import { DevicePolicySchema } from '../../../packages/records/src/index.js'
import { isWsl, windowsFreeGB, windowsMemoryCommand, windowsMemoryProbe, windowsMemoryReader } from '../src/windows-memory.js'

const policy = DevicePolicySchema.parse({})

it('uses the configured absolute command and only falls back to PATH for spawn errors', async () => {
  const path = '/test/Windows PowerShell/powershell.exe'
  const run = vi.fn(async () => '4000000')
  expect(await windowsMemoryProbe(path, run)).toBe('4000000')
  expect(run).toHaveBeenCalledWith(windowsMemoryCommand(path))
  for (const code of ['ENOENT', 'ENOTDIR', 'EACCES']) {
    const fallback = vi.fn().mockRejectedValueOnce(Object.assign(new Error('not executable'), { code })).mockResolvedValue('2000000')
    expect(await windowsMemoryProbe(path, fallback)).toBe('2000000')
    expect(fallback.mock.calls).toEqual([[windowsMemoryCommand(path)], [windowsMemoryCommand('powershell.exe')]])
  }
  const timedOut = vi.fn().mockRejectedValue(Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }))
  await expect(windowsMemoryProbe(path, timedOut)).rejects.toThrow('timed out')
  expect(timedOut).toHaveBeenCalledTimes(1)
})

it('detects WSL from its kernel or inherited interop environment and leaves other hosts alone', async () => {
  expect(isWsl('6.6-microsoft-standard-WSL2', {})).toBe(true)
  expect(isWsl('linux', { WSL_INTEROP: '/test/interop' })).toBe(true)
  expect(isWsl('linux', { WSL_DISTRO_NAME: 'test' })).toBe(true)
  expect(isWsl('linux', {})).toBe(false)
  const probe = vi.fn(async () => '1024')
  expect(windowsMemoryReader(policy, probe, false)()).toBeUndefined()
  await setImmediate()
  expect(probe).not.toHaveBeenCalled()
})

it('converts the measured 364 MiB idle-host shortage from PowerShell KiB, rejecting malformed readings', () => {
  expect(windowsFreeGB('\uFEFF372736\r\n')).toBe(364 * 1024 ** 2 / 1e9)
  expect(windowsFreeGB('0')).toBe(0)
  for (const text of ['', 'FreePhysicalMemory\n372736', '-1', 'NaN', '1.5', '1e6', '9007199254740992']) {
    expect(() => windowsFreeGB(text)).toThrow('Unreadable')
  }
})

it('never waits on a slow probe, shares one in-flight call and expires the default cache at exactly sixty seconds', async () => {
  let now = 0, resolve!: (value: string) => void
  const probe = vi.fn(() => new Promise<string>(done => { resolve = done }))
  const read = windowsMemoryReader(policy, probe, true, () => now)
  expect(read()).toBeNull()
  await setImmediate()
  for (let i = 0; i < 100; i++) expect(read()).toBeNull()
  expect(probe).toHaveBeenCalledTimes(1)
  resolve('4000000'); await setImmediate()
  expect(read()).toBe(4.096)
  now = 59999; expect(read()).toBe(4.096)
  now = 60000; expect(read()).toBeNull() // stale healthy memory never grants a start
  await setImmediate()
  expect(probe).toHaveBeenCalledTimes(2)
  now = 120000; expect(read()).toBeNull()
  expect(probe).toHaveBeenCalledTimes(2) // even a stuck refresh cannot stall a tick or spawn more probes
  resolve('372736'); await setImmediate()
  expect(read()).toBe(364 * 1024 ** 2 / 1e9)
})

it('retries failures without caching them, respects a configured cache duration and invalidates on clock rollback', async () => {
  let now = 10
  const probe = vi.fn().mockRejectedValueOnce(new Error('timed out')).mockResolvedValueOnce('bad').mockResolvedValue('2000000')
  const read = windowsMemoryReader({ ...policy, windowsMemoryCacheMs: 100 }, probe, true, () => now)
  expect(read()).toBeNull(); await setImmediate()
  expect(read()).toBeNull(); await setImmediate()
  expect(read()).toBeNull(); await setImmediate()
  expect(read()).toBe(2.048)
  now = 109; expect(read()).toBe(2.048)
  now = 110; expect(read()).toBeNull(); await setImmediate()
  now = 109; expect(read()).toBeNull(); await setImmediate()
  expect(probe).toHaveBeenCalledTimes(5)
})
