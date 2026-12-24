import { describe, expect, it, vi } from 'vitest'

import { pushWorkspace } from '../src/workspace-push.js'
import type { GitCommandResult } from '../src/workspace-push.js'

const tip = 'b'.repeat(40)
const ok = (stdout = ''): GitCommandResult => ({ code: 0, stdout, stderr: '' })

describe('pushWorkspace', () => {
  it('skips an up-to-date branch without asking the SSH agent', async () => {
    const calls: string[] = []
    const sshCalls: string[] = []
    const runner = vi.fn(async (_command: string, args: readonly string[]): Promise<GitCommandResult> => {
      if (args[0] === 'rev-parse') return ok(tip)
      calls.push(args.join(' '))
      if (args.includes('push')) {
        sshCalls.push('Permission denied (publickey). VAULT_LOCKED')
        return { code: 255, stdout: '', stderr: sshCalls.at(-1)! }
      }
      return ok('0\n')
    })

    await expect(pushWorkspace(runner, '/workspace', 'feature')).resolves.toEqual({ kind: 'up-to-date' })
    expect(calls).toEqual(['rev-list --count refs/remotes/origin/feature..' + tip])
    expect(sshCalls).toEqual([])
  })

  it('pushes and reports the number of commits ahead', async () => {
    const calls: string[] = []
    const runner = vi.fn(async (_command: string, args: readonly string[]): Promise<GitCommandResult> => {
      if (args[0] === 'rev-parse') return ok(tip)
      calls.push(args.join(' '))
      return args[0] === 'rev-list' ? ok('2\n') : ok()
    })

    await expect(pushWorkspace(runner, '/workspace', 'feature')).resolves.toEqual({ kind: 'pushed', commits: 2 })
    expect(calls).toEqual(['rev-list --count refs/remotes/origin/feature..' + tip, '-c core.sshCommand=ssh -o BatchMode=yes push --no-follow-tags --recurse-submodules=no origin ' + tip + ':refs/heads/feature'])
  })

  it('still pushes when the upstream count fails', async () => {
    const calls: string[] = []
    const runner = vi.fn(async (_command: string, args: readonly string[]): Promise<GitCommandResult> => {
      if (args[0] === 'rev-parse') return ok(tip)
      calls.push(args.join(' '))
      return args[0] === 'rev-list'
        ? { code: 128, stdout: '', stderr: 'no upstream configured' }
        : ok()
    })

    await expect(pushWorkspace(runner, '/workspace', 'feature')).resolves.toEqual({ kind: 'pushed', commits: 0 })
    expect(calls).toEqual(['rev-list --count refs/remotes/origin/feature..' + tip, '-c core.sshCommand=ssh -o BatchMode=yes push --no-follow-tags --recurse-submodules=no origin ' + tip + ':refs/heads/feature'])
  })

  it('maps a locked-vault push failure to credentials-locked', async () => {
    const runner = vi.fn(async (_command: string, args: readonly string[]): Promise<GitCommandResult> =>
      args[0] === 'rev-parse' ? ok(tip) : args[0] === 'rev-list'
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
      args[0] === 'rev-parse' ? ok(tip) : args[0] === 'rev-list'
        ? ok('1\n')
        : { code: 1, stdout: '', stderr: 'remote rejected the update' },
    )

    await expect(pushWorkspace(runner, '/workspace', 'feature')).resolves.toEqual({
      kind: 'refused',
      detail: 'remote rejected the update',
    })
  })
})

it.each(['git@github.com:org/repo.git', 'ssh://git@github.com/org/repo'])(
  'retries a locked SSH push to %s with the same object and gh credentials',
  async (url) => {
    const calls: string[][] = []
    const sha = 'a'.repeat(40)
    const result = await pushWorkspace(async (_, args) => {
      calls.push([...args])
      if (args.includes('rev-parse')) return ok(sha)
      if (args.includes('rev-list')) return ok('1')
      if (args.includes('get-url')) return ok(url)
      if (args.includes('origin')) return { code: 255, stdout: '', stderr: 'Permission denied (publickey).' }
      return ok()
    }, '/workspace', 'topic')
    expect(result).toEqual({ kind: 'pushed', commits: 1 })
    const pushes = calls.filter(args => args.includes('push'))
    expect(pushes.map(args => args.at(-1))).toEqual(Array(2).fill(sha + ':refs/heads/topic'))
    expect(pushes[1]).toEqual(expect.arrayContaining(['credential.helper=!gh auth git-credential', 'https://github.com/org/repo.git']))
    expect(pushes.flat()).not.toContain('--force')
  },
)
