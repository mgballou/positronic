import { describe, expect, it, vi } from 'vitest'

import { pushWorkspace } from '../src/workspace-push.js'
import type { GitCommandResult } from '../src/workspace-push.js'

const ok = (stdout = ''): GitCommandResult => ({ code: 0, stdout, stderr: '' })

describe('pushWorkspace', () => {
  it('skips an up-to-date branch without asking the SSH agent', async () => {
    const calls: string[] = []
    const sshCalls: string[] = []
    const runner = vi.fn(async (_command: string, args: readonly string[]): Promise<GitCommandResult> => {
      calls.push(args.join(' '))
      if (args[0] === 'push') {
        sshCalls.push('Permission denied (publickey). VAULT_LOCKED')
        return { code: 255, stdout: '', stderr: sshCalls.at(-1)! }
      }
      return ok('0\n')
    })

    await expect(pushWorkspace(runner, '/workspace', 'feature')).resolves.toEqual({ kind: 'up-to-date' })
    expect(calls).toEqual(['rev-list --count @{upstream}..HEAD'])
    expect(sshCalls).toEqual([])
  })

  it('pushes and reports the number of commits ahead', async () => {
    const calls: string[] = []
    const runner = vi.fn(async (_command: string, args: readonly string[]): Promise<GitCommandResult> => {
      calls.push(args.join(' '))
      return args[0] === 'rev-list' ? ok('2\n') : ok()
    })

    await expect(pushWorkspace(runner, '/workspace', 'feature')).resolves.toEqual({ kind: 'pushed', commits: 2 })
    expect(calls).toEqual(['rev-list --count @{upstream}..HEAD', 'push origin feature'])
  })

  it('still pushes when the upstream count fails', async () => {
    const calls: string[] = []
    const runner = vi.fn(async (_command: string, args: readonly string[]): Promise<GitCommandResult> => {
      calls.push(args.join(' '))
      return args[0] === 'rev-list'
        ? { code: 128, stdout: '', stderr: 'no upstream configured' }
        : ok()
    })

    await expect(pushWorkspace(runner, '/workspace', 'feature')).resolves.toEqual({ kind: 'pushed', commits: 0 })
    expect(calls).toEqual(['rev-list --count @{upstream}..HEAD', 'push origin feature'])
  })

  it('maps a locked-vault push failure to credentials-locked', async () => {
    const runner = vi.fn(async (_command: string, args: readonly string[]): Promise<GitCommandResult> =>
      args[0] === 'rev-list'
        ? ok('1\n')
        : { code: 255, stdout: '', stderr: 'git@example.invalid: Permission denied (publickey). VAULT_LOCKED' },
    )

    await expect(pushWorkspace(runner, '/workspace', 'feature')).resolves.toEqual({
      kind: 'credentials-locked',
      detail: 'git@example.invalid: Permission denied (publickey). VAULT_LOCKED',
    })
  })

  it('maps other push failures to refused', async () => {
    const runner = vi.fn(async (_command: string, args: readonly string[]): Promise<GitCommandResult> =>
      args[0] === 'rev-list'
        ? ok('1\n')
        : { code: 1, stdout: '', stderr: 'remote rejected the update' },
    )

    await expect(pushWorkspace(runner, '/workspace', 'feature')).resolves.toEqual({
      kind: 'refused',
      detail: 'remote rejected the update',
    })
  })
})
