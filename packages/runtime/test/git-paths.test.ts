/**
 * **The paths a Codex or Copilot row is granted in its own repo, read off real
 * repos**.
 *
 * 7 October, codex-cli 0.160.0: the workspace-write sandbox keeps `<cwd>/.git`
 * read-only, so a row could neither fetch nor commit. The whole `.git` fixes
 * that and also lets the row write `hooks/` and `config`, which git runs
 * outside the sandbox, so the grant is a list of names. A linked worktree is
 * the case a string guess gets wrong: its `.git` is a file, and git writes in
 * two directories.
 *
 * Every git here runs under a scratch HOME with no global or system config, so
 * the host's settings never reach a test.
 */

import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { gitEnvFor } from '@positronic/deciding'

import { codexGitGrants, gitGrantsFor, gitPathsFor } from '../src/git-paths.js'

let base: string

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'git-paths-')))
  await mkdir(join(base, 'home'))
  vi.stubEnv('HOME', join(base, 'home'))
  vi.stubEnv('XDG_CONFIG_HOME', join(base, 'home', '.config'))
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1')
  vi.stubEnv('GIT_CONFIG_GLOBAL', join(base, 'home', 'gitconfig'))
})

afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(base, { recursive: true, force: true })
})

/** The process env with no `GIT_*` from the host, then the scratch HOME the stubs set. */
const cleanEnv = (): Record<string, string | undefined> => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: process.env['GIT_CONFIG_GLOBAL'],
})

const git = (cwd: string, ...args: string[]): string =>
  execFileSync(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args],
    { cwd, env: cleanEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  )

async function repoAt(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true })
  git(dir, 'init', '-q')
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'first')
  return dir
}

const under = (dir: string, ...names: string[]): string[] => names.map((n) => join(dir, n))

/** What fetch, add, commit and switch write, measured against codex-cli 0.160.0. */
const ORDINARY = [
  'objects',
  'refs',
  'logs',
  'packed-refs',
  'packed-refs.lock',
  'index',
  'index.lock',
  'FETCH_HEAD',
  'COMMIT_EDITMSG',
  'HEAD',
  'HEAD.lock',
  'ORIG_HEAD',
  'ORIG_HEAD.lock',
]

describe('gitPathsFor', () => {
  it('names the fetch-and-commit paths of an ordinary checkout, absolute', async () => {
    const repo = await repoAt(join(base, 'repo'))

    expect(await gitPathsFor(repo)).toEqual(under(join(repo, '.git'), ...ORDINARY))
  })

  it('never names .git itself, hooks or config', async () => {
    const repo = await repoAt(join(base, 'repo'))
    const paths = await gitPathsFor(repo)
    const dot = join(repo, '.git')

    expect(paths).not.toContain(dot)
    expect(paths).not.toContain(join(dot, 'hooks'))
    expect(paths).not.toContain(join(dot, 'config'))
    for (const path of paths) expect(path.startsWith(`${dot}/`)).toBe(true)
  })

  it('names the same paths from a subdirectory of the repo', async () => {
    const repo = await repoAt(join(base, 'repo'))
    await mkdir(join(repo, 'src'))

    expect(await gitPathsFor(join(repo, 'src'))).toEqual(await gitPathsFor(repo))
  })

  it('splits a linked worktree: shared names in the main .git, its own in worktrees/<name>', async () => {
    const repo = await repoAt(join(base, 'repo'))
    const linked = join(base, 'linked')
    git(repo, 'worktree', 'add', '-q', '-b', 'side', linked)
    const common = join(repo, '.git')
    const own = join(common, 'worktrees', 'linked')

    expect(await gitPathsFor(linked)).toEqual([
      ...under(common, 'objects', 'refs', 'logs', 'packed-refs', 'packed-refs.lock'),
      ...under(
        own,
        'index',
        'index.lock',
        'FETCH_HEAD',
        'COMMIT_EDITMSG',
        'HEAD',
        'HEAD.lock',
        'ORIG_HEAD',
        'ORIG_HEAD.lock',
        'logs',
      ),
    ])
  })

  it("leaves the main checkout's HEAD and index out of a linked worktree's grant", async () => {
    const repo = await repoAt(join(base, 'repo'))
    const linked = join(base, 'linked')
    git(repo, 'worktree', 'add', '-q', '-b', 'side', linked)
    const paths = await gitPathsFor(linked)

    expect(paths).not.toContain(join(repo, '.git', 'HEAD'))
    expect(paths).not.toContain(join(repo, '.git', 'index'))
  })

  it('names nothing for a directory in no repository', async () => {
    const plain = join(base, 'plain')
    await mkdir(plain)

    expect(await gitPathsFor(plain)).toEqual([])
  })

  it('names nothing for a directory that does not exist', async () => {
    expect(await gitPathsFor(join(base, 'missing'))).toEqual([])
  })

  it('never includes config or hooks in an ordinary checkout or worktree grant', async () => {
    const repo = await repoAt(join(base, 'clean-repo'))
    const linked = join(base, 'clean-linked')
    git(repo, 'worktree', 'add', '-q', '-b', 'side', linked)

    const repoPaths = await gitPathsFor(repo)
    expect(repoPaths.some((p) => p.endsWith('/config') || p.includes('/hooks'))).toBe(false)

    const linkedPaths = await gitPathsFor(linked)
    expect(linkedPaths.some((p) => p.endsWith('/config') || p.includes('/hooks'))).toBe(false)
  })

  it('answers for the repo cwd is in, whatever GIT_DIR the process holds', async () => {
    const repo = await repoAt(join(base, 'repo'))
    const other = await repoAt(join(base, 'other'))
    vi.stubEnv('GIT_DIR', join(other, '.git'))

    expect(await gitPathsFor(repo)).toEqual(under(join(repo, '.git'), ...ORDINARY))
  })
})

/**
 * **Codex's grants, written relative to its cwd**: herdr types the
 * launch line into a shell whose tty keeps 1,024 bytes of a line on macOS.
 */
describe('codexGitGrants', () => {
  it('writes the grants of a checkout relative to its root and to a directory below it', async () => {
    const repo = await repoAt(join(base, 'repo'))
    await mkdir(join(repo, 'lab'))
    const paths = await gitPathsFor(repo)

    expect(await codexGitGrants(repo, paths)).toEqual(ORDINARY.map((name) => `.git/${name}`))
    expect(await codexGitGrants(join(repo, 'lab'), paths)).toEqual(ORDINARY.map((name) => `../.git/${name}`))
  })

  it('resolves a symlinked cwd first, so the relative path lands in the real repo', async () => {
    const repo = await repoAt(join(base, 'repo'))
    await symlink(repo, join(base, 'alias'))

    expect(await codexGitGrants(join(base, 'alias'), await gitPathsFor(repo))).toEqual(ORDINARY.map((name) => `.git/${name}`))
  })

  it('keeps a path absolute when the relative form is no shorter', async () => {
    expect(await codexGitGrants(join(base, 'a', 'b', 'c', 'd', 'e'), ['/x/.git/index'])).toEqual(['/x/.git/index'])
  })

  it('writes only Codex grants relative: Copilot keeps the absolute paths', async () => {
    const repo = await repoAt(join(base, 'repo'))
    const paths = await gitPathsFor(repo)

    expect(await gitGrantsFor('copilot', repo, paths)).toEqual(paths)
    expect(await gitGrantsFor('codex', repo, paths)).toEqual(await codexGitGrants(repo, paths))
  })
})

/**
 * **The settings, run through real git.** A string compare says what the env
 * is; only git says what it does. 7 October, codex-cli 0.160.0: `git switch -c
 * feat origin/main` in a sandbox that cannot write `.git/config` exited 1 on
 * `could not lock config file`, because git was recording an upstream.
 */
describe('gitEnvFor, read by git', () => {
  /** A clone with `origin/main` to branch from. */
  async function clone(): Promise<string> {
    const origin = await repoAt(join(base, 'origin'))
    git(origin, 'branch', '-M', 'main')
    const work = join(base, 'work')
    git(base, 'clone', '-q', origin, work)
    return work
  }

  const run = (cwd: string, env: Readonly<Record<string, string>>, ...args: string[]): string =>
    execFileSync('git', args, {
      cwd,
      env: { ...cleanEnv(), ...env },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })

  const PATHS = ['/anywhere/.git/index']

  it('reads back as the two settings, off', async () => {
    const work = await clone()
    const env = gitEnvFor('codex', PATHS) ?? {}

    expect(run(work, env, 'config', '--get', 'branch.autoSetupMerge').trim()).toBe('false')
    expect(run(work, env, 'config', '--get', 'push.autoSetupRemote').trim()).toBe('false')
  })

  it('makes a branch off origin/main that tracks nothing, so git never asks for .git/config', async () => {
    const work = await clone()
    const env = gitEnvFor('codex', PATHS) ?? {}
    run(work, env, 'switch', '-q', '-c', 'feat', 'origin/main')

    expect(() => run(work, env, 'config', '--get', 'branch.feat.remote')).toThrow()
    expect(run(work, env, 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('feat')
  })

  it('is what stops the tracking: the same switch with no env records origin', async () => {
    const work = await clone()
    run(work, {}, 'switch', '-q', '-c', 'feat', 'origin/main')

    expect(run(work, {}, 'config', '--get', 'branch.feat.remote').trim()).toBe('origin')
  })

  it('keeps a setting the login already put in GIT_CONFIG_PARAMETERS', async () => {
    const work = await clone()
    const env = gitEnvFor('codex', PATHS, { GIT_CONFIG_PARAMETERS: "'user.name'='someone'" }) ?? {}

    expect(run(work, env, 'config', '--get', 'user.name').trim()).toBe('someone')
    expect(run(work, env, 'config', '--get', 'branch.autoSetupMerge').trim()).toBe('false')
  })

  /** Why the settings are one variable: a count that outlives its keys breaks every command. */
  it('is not the COUNT family, whose count without a key fails every git command', async () => {
    const work = await clone()

    expect(() => run(work, { GIT_CONFIG_COUNT: '1' }, 'status')).toThrow(/GIT_CONFIG_KEY_0/)
    expect(() => run(work, gitEnvFor('codex', PATHS) ?? {}, 'status')).not.toThrow()
  })
})
