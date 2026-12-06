/** Conflict row D: handoff worktrees are unique and never adopted (proposal 007). */

import { execFileSync } from 'node:child_process'
import { lstat, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { createHandoffWorktree, handoffWorktreePath } from '../../src/index.js'

const root = { path: '' }
const git = (program: string, args: string[]): string => execFileSync(program, args, { encoding: 'utf8' })

const repository = async (name = 'project'): Promise<string> => {
  root.path ||= await mkdtemp(join(tmpdir(), 'positronic-conflict-d-'))
  const repo = join(root.path, name)
  await mkdir(repo)
  execFileSync('git', ['init', repo])
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Conflict Test'])
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'conflict@example.invalid'])
  await writeFile(join(repo, 'README.md'), 'fixture\n')
  execFileSync('git', ['-C', repo, 'add', 'README.md'])
  execFileSync('git', ['-C', repo, '-c', 'commit.gpgsign=false', 'commit', '-m', 'fixture'])
  return repo
}

afterEach(async () => {
  if (root.path) await rm(root.path, { recursive: true, force: true })
  root.path = ''
})

describe('D: two handoffs never share a checkout, branch or worktree name', () => {
  it('uses the real top-level repo path for aliases and nested folders', async () => {
    const repo = await repository()
    const other = await repository('other-project')
    const nested = join(repo, 'packages')
    const alias = join(root.path, 'project-alias')
    await mkdir(nested)
    await symlink(repo, alias)
    const first = await handoffWorktreePath('/tmp/state', 'nova', repo, 'h-abcdef', git)
    const nestedPath = await handoffWorktreePath('/tmp/state', 'nova', nested, 'h-abcdef', git)
    const aliasPath = await handoffWorktreePath('/tmp/state', 'nova', alias, 'h-abcdef', git)
    const second = await handoffWorktreePath('/tmp/state', 'nova', other, 'h-abcdef', git)
    const third = await handoffWorktreePath('/tmp/state', 'vega', repo, 'h-fedcba', git)

    expect(relative('/tmp/state', first).split('/')).toMatchObject([
      'worktrees', 'nova', expect.stringMatching(/^repo-[a-f0-9]+$/), 'h-abcdef',
    ])
    expect(nestedPath).toBe(first)
    expect(aliasPath).toBe(first)
    expect(new Set([first, second, third]).size).toBe(3)
  })

  it('creates a top-level checkout but starts in the requested subdirectory', async () => {
    const repo = await repository()
    const subdirectory = join(repo, 'packages', 'cli')
    await mkdir(subdirectory, { recursive: true })
    await writeFile(join(subdirectory, 'README.md'), 'tracked folder\n')
    execFileSync('git', ['-C', repo, 'add', 'packages/cli/README.md'])
    execFileSync('git', ['-C', repo, '-c', 'commit.gpgsign=false', 'commit', '-m', 'add nested folder'])
    const state = join(root.path, 'state')
    const worktree = await createHandoffWorktree(state, 'nova', subdirectory, 'h-abcdef', git)
    expect(worktree.path).toBe(await handoffWorktreePath(state, 'nova', repo, 'h-abcdef', git))
    expect(worktree.cwd).toBe(join(worktree.path, 'packages', 'cli'))
    expect(await lstat(worktree.path)).toBeDefined()
    execFileSync('git', ['-C', repo, 'worktree', 'remove', '--force', worktree.path])

    let gitCalled = false
    const unownedPath = await handoffWorktreePath(state, 'nova', repo, 'h-111111', git)
    await mkdir(unownedPath, { recursive: true })
    await expect(createHandoffWorktree(state, 'nova', repo, 'h-111111', (program, args) => {
      if (args.includes('worktree')) gitCalled = true
      return git(program, args)
    }))
      .rejects.toThrow('refusing to reuse it')
    expect(gitCalled).toBe(false)
  })

  it('falls back to the worktree root when the requested folder is untracked', async () => {
    const repo = await repository()
    const untracked = join(repo, 'scratch', 'nested')
    await mkdir(untracked, { recursive: true })
    const worktree = await createHandoffWorktree(join(root.path, 'state'), 'nova', untracked, 'h-abcdef', git)

    expect(worktree.cwd).toBe(worktree.path)
    expect(await lstat(worktree.path)).toBeDefined()
    await expect(lstat(join(worktree.path, 'scratch', 'nested'))).rejects.toMatchObject({ code: 'ENOENT' })
    execFileSync('git', ['-C', repo, 'worktree', 'remove', '--force', worktree.path])
  })
})
