import { expect, it } from 'vitest'
import { cleanupRunPane } from '../src/run-pane-cleanup.js'
import { gpuBusy } from '../src/device-health.js'
import { DevicePolicySchema } from '../../../packages/records/src/index.js'
import type { InstallConfig } from '../../cli/src/install-config.js'

const config = { folder: '/tmp/test', session: 'test' } as InstallConfig

it('preserves dirty, unknown and still-working panes; closes only a known clean idle pane in its session', async () => {
  const commands: string[][] = []
  let dirty = ' M tracked.txt\n?? untracked.txt', status = 'idle'
  const effects = {
    external: async () => dirty,
    run: (_program: string, args: string[]) => {
      commands.push(args)
      return JSON.stringify({ result: { agent: { agent_status: status } } })
    },
  }
  expect(await cleanupRunPane(config, 'owned', '/tmp/test', effects)).toContain('uncommitted work')
  expect(commands).toEqual([])
  dirty = ''; status = 'working'
  expect(await cleanupRunPane(config, 'owned', '/tmp/test', effects)).toContain('kept: agent working')
  status = 'unknown'
  expect(await cleanupRunPane(config, 'owned', '/tmp/test', effects)).toContain('kept: agent unknown')
  status = 'done'
  expect(await cleanupRunPane(config, 'owned', '/tmp/test', effects)).toContain('closed:')
  expect(commands.at(-1)).toEqual(['--session', 'test', 'pane', 'close', 'owned'])
  expect(await cleanupRunPane(config, 'owned', '/tmp/test', { ...effects, external: async () => { throw new Error('not a repo') } })).toContain('kept: inspection failed')
})

it('reads nvidia-smi memory and utilization, or a JSON GPU probe, and rejects unknown readings', () => {
  const policy = DevicePolicySchema.parse({})
  expect(gpuBusy('0, 0\n', policy)).toBe(false)
  expect(gpuBusy('891, 1', policy)).toBe(false)
  expect(gpuBusy('891, 4', policy)).toBe(false)
  expect(gpuBusy('1023, 0\n', policy)).toBe(false)
  expect(gpuBusy('1024, 0\n', policy)).toBe(true)
  expect(gpuBusy('891, 1', { ...policy, gpuMemoryBusyMB: 500 })).toBe(true)
  expect(gpuBusy('0, 10\n', policy)).toBe(true)
  expect(gpuBusy('{"held":true}', policy)).toBe(true)
  expect(() => gpuBusy('N/A, N/A', policy)).toThrow('Unreadable')
  expect(() => gpuBusy('', policy)).toThrow('Unreadable')
})
