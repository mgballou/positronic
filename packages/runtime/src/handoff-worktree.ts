import { createHash } from 'node:crypto'
import { lstat, mkdir, readFile, realpath, rmdir, unlink, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'

export type GitCommand = (program: string, args: string[], cwd?: string) => string

type RepositoryLocation = { readonly root: string; readonly requested: string; readonly subdirectory: string }
type WorktreeOwner = { readonly version: 1; readonly instance: string; readonly repoRoot: string; readonly id: string }
export type HandoffWorktree = { readonly path: string; readonly cwd: string }

const repositoryLocation = async (repo: string, run: GitCommand): Promise<RepositoryLocation> => {
  const requested = await realpath(repo)
  const topLevel = run('git', ['-C', requested, 'rev-parse', '--show-toplevel']).trim()
  if (topLevel === '') throw new Error(`Git did not return a repository root for ${repo}`)
  const root = await realpath(topLevel)
  const subdirectory = relative(root, requested)
  if (subdirectory === '..' || subdirectory.startsWith(`..${sep}`) || isAbsolute(subdirectory)) {
    throw new Error(`Requested handoff folder ${repo} is outside repository root ${root}`)
  }
  return { root, requested, subdirectory }
}

const pathForRoot = (stateDirectory: string, instance: string, repoRoot: string, id: string): string => {
  if (!/^[a-z][a-z0-9_-]{0,31}$/.test(instance)) throw new Error(`Invalid handoff instance ${instance}`)
  // `h-…`, or the name of the queue row the handoff took.
  if (!/^[a-z][a-z0-9_-]{0,31}$/.test(id)) throw new Error(`Invalid handoff record id ${id}`)
  const repoKey = createHash('sha256').update(repoRoot).digest('hex').slice(0, 16)
  return join(stateDirectory, 'worktrees', instance, `repo-${repoKey}`, id)
}

/** Resolve aliases and nested folders before deriving the stable repository worktree path. */
export const handoffWorktreePath = async (
  stateDirectory: string,
  instance: string,
  repo: string,
  id: string,
  run: GitCommand,
): Promise<string> => {
  const location = await repositoryLocation(repo, run)
  return pathForRoot(stateDirectory, instance, location.root, id)
}

const ownerPath = (worktree: string): string => `${worktree}.owner.json`
const ownerFor = (instance: string, repoRoot: string, id: string): WorktreeOwner => ({ version: 1, instance, repoRoot, id })

const readOwner = async (worktree: string): Promise<WorktreeOwner | null> => {
  try {
    const parsed: unknown = JSON.parse(await readFile(ownerPath(worktree), 'utf8'))
    if (typeof parsed !== 'object' || parsed === null) throw new Error('invalid owner marker')
    const owner = parsed as Partial<WorktreeOwner>
    if (owner.version !== 1 || typeof owner.instance !== 'string' || typeof owner.repoRoot !== 'string' || typeof owner.id !== 'string') {
      throw new Error('invalid owner marker')
    }
    return owner as WorktreeOwner
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw new Error(`Cannot read handoff worktree owner at ${ownerPath(worktree)}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

const matchesOwner = (actual: WorktreeOwner | null, expected: WorktreeOwner): boolean =>
  actual?.version === expected.version && actual.instance === expected.instance &&
  actual.repoRoot === expected.repoRoot && actual.id === expected.id

const exists = async (path: string): Promise<boolean> => {
  try { await lstat(path); return true } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

/** Create a detached checkout for one handoff; only a marked leftover from this record may be retried. */
export const createHandoffWorktree = async (
  stateDirectory: string,
  instance: string,
  repo: string,
  id: string,
  run: GitCommand,
  options: { readonly reuse?: boolean } = {},
): Promise<HandoffWorktree> => {
  const location = await repositoryLocation(repo, run)
  const worktree = pathForRoot(stateDirectory, instance, location.root, id)
  const expectedOwner = ownerFor(instance, location.root, id)
  const currentOwner = await readOwner(worktree)
  if (await exists(worktree)) {
    if (!matchesOwner(currentOwner, expectedOwner)) {
      throw new Error(`Handoff worktree already exists at ${worktree}; refusing to reuse it`)
    }
    if (options.reuse) {
      const requestedCwd = join(worktree, location.subdirectory)
      return { path: worktree, cwd: await exists(requestedCwd) ? requestedCwd : worktree }
    }
    run('git', ['-C', location.root, 'worktree', 'remove', '--force', worktree])
    await unlink(ownerPath(worktree))
  } else if (currentOwner !== null) {
    if (!matchesOwner(currentOwner, expectedOwner)) {
      throw new Error(`Handoff worktree owner does not match ${worktree}; refusing to reuse it`)
    }
    await unlink(ownerPath(worktree))
  }

  await mkdir(dirname(worktree), { recursive: true })
  await writeFile(ownerPath(worktree), `${JSON.stringify(expectedOwner)}\n`, { flag: 'wx' })
  run('git', ['-C', location.root, 'worktree', 'add', '--detach', worktree])
  const requestedCwd = location.subdirectory === '' ? worktree : join(worktree, location.subdirectory)
  return { path: worktree, cwd: await exists(requestedCwd) ? requestedCwd : worktree }
}

/** Remove the checkout made by a start attempt that never reached the agent. */
export const discardHandoffWorktreeAfterFailedStart = async (
  repo: string,
  worktree: string,
  run: GitCommand,
): Promise<void> => {
  if (await exists(worktree)) {
    const location = await repositoryLocation(repo, run)
    const owner = await readOwner(worktree)
    if (owner === null || owner.repoRoot !== location.root) {
      throw new Error(`Refusing to discard handoff worktree without a matching owner marker: ${worktree}`)
    }
    run('git', ['-C', location.root, 'worktree', 'remove', '--force', worktree])
  }
  await unlink(ownerPath(worktree)).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  })
  await rmdir(dirname(worktree)).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOTEMPTY' && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  })
}
