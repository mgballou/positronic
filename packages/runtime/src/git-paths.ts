/**
 * **The paths inside a repo's git directory that a sandboxed task agent is
 * granted, so it can fetch and commit in its own repo**.
 *
 * 7 October, codex-cli 0.160.0: Codex's workspace-write sandbox keeps
 * `<cwd>/.git` read-only, so a row's `git fetch` exited 255 (`cannot open
 * .git/FETCH_HEAD: Operation not permitted`) and its `git commit` exited 128
 * (`Unable to create .git/index.lock`). `--add-dir <path>` is the grant that
 * fixes both (`argsFor` in `packages/deciding`).
 *
 * **Not `.git` itself, because `.git/hooks` and `.git/config` are in it.** A
 * row that could write either could plant a hook, or point `core.hooksPath`
 * elsewhere, and git would run it later outside the sandbox. The names below
 * pass fetch, add, commit and switch, and both writes are refused.
 *
 * **A path that does not exist yet may be granted**, and has to be: git
 * creates `index.lock`, `HEAD.lock` and `packed-refs.lock` to write the file
 * beside them, and a grant on `index` does not cover `index.lock`. `objects`,
 * `refs` and `logs` are directories and cover what is under them.
 *
 * **What the narrow grant does not reach:** `rebase`, `merge`, `cherry-pick`,
 * `stash`, `git worktree add`, and tracking setup, which writes `.git/config`.
 * A row that needs one still asks for help. The two tracking writes a plain
 * command would make are turned off at launch (`gitEnvFor`).
 *
 * **In a linked worktree `.git` is a file and git writes in two places.** The
 * objects, refs and packed refs are the main checkout's (`--git-common-dir`);
 * the index, `HEAD`, `FETCH_HEAD` and the commit message are the worktree's
 * own (`--git-dir`, `<main>/.git/worktrees/<name>`). Each name is granted
 * under the directory it lives in, absolute, so a worktree cannot move the
 * main checkout's `HEAD` or index, and neither can write `.git/config` or
 * `.git/hooks/*`. In an ordinary checkout the two are one directory and get
 * both lists.
 *
 * A `cwd` that is in no repository, or does not exist, answers `[]` and so
 * grants nothing; the start goes on without the grant.
 */

import { execFile } from 'node:child_process'
import { realpath } from 'node:fs/promises'
import { relative } from 'node:path'

/** Shared by every worktree of a repository: the object store and the refs. */
export const SHARED_GIT_NAMES = [
  'objects',
  'refs',
  'logs',
  'packed-refs',
  'packed-refs.lock',
] as const

/** One checkout's own: its index, `HEAD`, the last fetch and the commit message. */
export const CHECKOUT_GIT_NAMES = [
  'index',
  'index.lock',
  'FETCH_HEAD',
  'COMMIT_EDITMSG',
  'HEAD',
  'HEAD.lock',
  'ORIG_HEAD',
  'ORIG_HEAD.lock',
  'logs',
] as const

/** How long git may take to name its directories before the grant is given up. */
const GIT_PATHS_TIMEOUT_MS = 10_000

/**
 * Variables that would point git at a repository other than the one `cwd` is
 * in. A daemon started from a git hook, or a shell that exported one, would
 * otherwise grant the wrong repository's paths.
 */
const REPOSITORY_VARIABLES = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE'] as const

const gitEnvironment = (): NodeJS.ProcessEnv => {
  const env = { ...process.env }
  for (const name of REPOSITORY_VARIABLES) delete env[name]
  return env
}

const revParse = (cwd: string): Promise<string | null> =>
  new Promise((resolve) => {
    execFile(
      'git',
      ['rev-parse', '--path-format=absolute', '--git-common-dir', '--git-dir'],
      { cwd, timeout: GIT_PATHS_TIMEOUT_MS, env: gitEnvironment(), encoding: 'utf8' },
      (error, stdout) => resolve(error === null ? stdout : null),
    )
  })

/**
 * The absolute git paths a Codex or Copilot start in `cwd` is granted: the
 * shared names under the common git directory, then the checkout's own names
 * under its git directory, with no name twice. `[]` when `cwd` is in no
 * repository, does not exist, or git cannot answer.
 */
export async function gitPathsFor(cwd: string): Promise<readonly string[]> {
  const stdout = await revParse(cwd)
  if (stdout === null) return []
  const [common, own] = stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('/'))
  if (common === undefined || own === undefined) return []
  return [
    ...new Set([
      ...SHARED_GIT_NAMES.map((name) => `${common}/${name}`),
      ...CHECKOUT_GIT_NAMES.map((name) => `${own}/${name}`),
    ]),
  ]
}

/**
 * **A Codex start's git grants, written relative to its `cwd` where that is
 * shorter**. `herdr agent start` types the launch line into the
 * pane's shell, sometimes before the shell has drawn its first prompt. The
 * tty is then in canonical mode, where macOS keeps 1,024 bytes of a line
 * (`MAX_CANON`) and drops the rest, Enter included, so the agent never starts.
 * Thirteen absolute `.git` grants under a nested project made a 1,083-byte
 * line, and on 23 and 24 October 38 and 33 core starts ended refused.
 * codex-cli 0.160.0 resolves a relative `--add-dir` against its working
 * directory. Copilot and `gitEnvFor` keep the absolute paths: only Codex was
 * measured to resolve them, and only the argv is long.
 *
 * `cwd` is resolved first, because git answers with real paths and Codex
 * resolves against the directory it runs in, so a symlinked `cwd` would
 * otherwise get a `../` chain that lands somewhere else. Each path stays as
 * given when the relative form is no shorter.
 */
export async function codexGitGrants(cwd: string, paths: readonly string[]): Promise<readonly string[]> {
  const real = await realpath(cwd).catch(() => cwd)
  return paths.map((path) => {
    const near = relative(real, path)
    return near !== '' && near.length < path.length ? near : path
  })
}

/**
 * The git paths one start in `cwd` passes as `--add-dir`: `gitPathsFor`, and
 * for Codex written nearer its `cwd` (`codexGitGrants`). `paths` are the
 * absolute ones `gitEnvFor` reads; `grants` are what goes on the command line.
 */
export async function gitGrantsFor(
  kind: string,
  cwd: string,
  paths: readonly string[],
): Promise<readonly string[]> {
  return kind === 'codex' ? codexGitGrants(cwd, paths) : paths
}
