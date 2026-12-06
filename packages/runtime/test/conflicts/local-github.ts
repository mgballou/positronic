/**
 * A stand-in for GitHub made of a local bare repository. `merge` lands a
 * branch in `main` the way the merge button would, and `gh` answers
 * `gh pr list --state open` from what the bare repository holds. This is not a
 * hosted merge: no network, no checks service, no branch protection.
 */

import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'

import { PULL_REQUEST_LIMIT } from '../../../../apps/daemon/src/path-gate.js'
import type { GhRunner } from '../../../../apps/daemon/src/path-gate.js'

const exec = promisify(execFile)

const ISOLATED = {
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.test',
  GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.test',
}

export const git = async (cwd: string, ...args: string[]): Promise<string> =>
  (await exec('git', ['-c', 'commit.gpgsign=false', ...args], { cwd, env: { ...process.env, ...ISOLATED } })).stdout.trim()

export type LocalGithub = {
  readonly root: string
  readonly bare: string
  /** The checkout a queue row works in. */
  readonly work: string
  /** Push a branch that changes `files` off `main`: a pull request opens. */
  open(branch: string, files: readonly string[]): Promise<void>
  /** Merge a branch into `main` the way the merge button does. */
  merge(branch: string): Promise<void>
  /** Land an unrelated commit on `main`, so every open branch has a stale base. */
  moveMain(file: string): Promise<void>
  /** Close a pull request without merging it. */
  close(branch: string): void
  /** Make the transport fail, as GitHub being unreachable does. */
  readonly transport: { down: boolean; readonly calls: string[] }
  /** Check results a hosted service would show; `gh pr list --state open` does not change with them. */
  readonly checks: Map<string, 'passed' | 'failed' | 'pending'>
  readonly gh: GhRunner
}

export async function localGithub(): Promise<LocalGithub> {
  const root = await mkdtemp(join(tmpdir(), 'positronic-github-'))
  const bare = join(root, 'origin.git')
  const work = join(root, 'work')
  await mkdir(bare)
  await git(bare, 'init', '--bare', '--initial-branch=main')
  await exec('git', ['clone', bare, work], { env: { ...process.env, ...ISOLATED } })
  await git(work, 'checkout', '-b', 'main')
  const write = async (file: string, text: string) => {
    await mkdir(dirname(join(work, file)), { recursive: true })
    await writeFile(join(work, file), text)
  }
  await write('src/a/x.ts', 'export const x = 1\n')
  await write('src/b/y.ts', 'export const y = 1\n')
  await write('src/c/z.ts', 'export const z = 1\n')
  await git(work, 'add', '.')
  await git(work, 'commit', '-m', 'seed')
  await git(work, 'push', 'origin', 'main')

  const closed = new Set<string>()
  const numbers = new Map<string, number>()
  const checks = new Map<string, 'passed' | 'failed' | 'pending'>()
  const transport = { down: false, calls: [] as string[] }

  const onBranch = async (branch: string, change: () => Promise<void>) => {
    await git(work, 'checkout', '-B', branch, 'origin/main')
    await change()
    await git(work, 'add', '.')
    await git(work, 'commit', '-m', `change on ${branch}`)
    await git(work, 'push', 'origin', branch)
    await git(work, 'checkout', 'main')
  }

  const gh: GhRunner = async (args, cwd) => {
    transport.calls.push(`${args.join(' ')} @ ${cwd}`)
    if (transport.down) throw new Error('gh: HTTP 502 (injected)')
    // Exactly the call the daemon makes: a filter on checks or review state would drop a failing PR from the list, so it is refused here.
    const expected = `pr list --state open --limit ${PULL_REQUEST_LIMIT} --json number,headRefName,files`
    if (args.join(' ') !== expected) throw new Error(`unexpected gh call: ${args.join(' ')}`)
    const branches = (await git(bare, 'for-each-ref', '--format=%(refname:short)', 'refs/heads')).split('\n').filter((name) => name !== '' && name !== 'main')
    const open = []
    for (const branch of branches) {
      const merged = await exec('git', ['merge-base', '--is-ancestor', branch, 'main'], { cwd: bare, env: { ...process.env, ...ISOLATED } }).then(() => true, () => false)
      if (merged || closed.has(branch)) continue
      if (!numbers.has(branch)) numbers.set(branch, numbers.size + 1)
      const files = (await git(bare, 'diff', '--name-only', `main...${branch}`)).split('\n').filter(Boolean)
      open.push({ number: numbers.get(branch), headRefName: branch, files: files.map((path) => ({ path })) })
    }
    return JSON.stringify(open)
  }

  return {
    root, bare, work, transport, checks, gh,
    async open(branch, files) {
      checks.set(branch, 'pending')
      await onBranch(branch, async () => { for (const file of files) await write(file, `// ${branch}\n`) })
    },
    async merge(branch) {
      await git(work, 'fetch', 'origin')
      await git(work, 'checkout', '-B', 'landing', 'origin/main')
      await git(work, 'merge', '--no-ff', '-m', `Merge ${branch}`, `origin/${branch}`)
      await git(work, 'push', 'origin', 'landing:main')
      await git(work, 'checkout', 'main')
    },
    async moveMain(file) {
      await git(work, 'fetch', 'origin')
      await git(work, 'checkout', '-B', 'landing', 'origin/main')
      await write(file, '// unrelated\n')
      await git(work, 'add', '.')
      await git(work, 'commit', '-m', 'unrelated change')
      await git(work, 'push', 'origin', 'landing:main')
      await git(work, 'checkout', 'main')
    },
    close(branch) { closed.add(branch) },
  }
}
