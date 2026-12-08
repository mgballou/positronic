/** Run `git` in a folder on this machine and return its output; throws when git fails. */
export type Git = (args: readonly string[], cwd: string) => string

export type LocalCheckout = {
  /** The top of the working tree. */
  readonly top: string
  /** The row's folder relative to the top: empty, or ending in `/`. */
  readonly prefix: string
  readonly origin: string
  readonly branch: string
}

/** A remote another machine can reach: a URL with a server in it, never a folder here. */
export function sharedOrigin(url: string): boolean {
  if (/^(?:https?|ssh|git):\/\//.test(url)) return true
  return /^(?:[A-Za-z0-9_.-]+@)?[A-Za-z0-9.-]{2,}:(?!\/\/|:)[^\\]+$/.test(url)
}

/** A URL that carries a password or token would be copied to the other host. */
const carriesSecret = (url: string): boolean => /^[a-z]+:\/\/[^/@]*:[^/@]*@/.test(url) || /^https?:\/\/[^/]*@/.test(url)

/**
 * The checkout a second host can rebuild from `origin`, or why it cannot: the
 * folder must be on a branch of a shared remote, with no uncommitted change to a
 * tracked file and no commit the remote lacks.
 */
export function inspectCheckout(cwd: string, git: Git): LocalCheckout | { readonly why: string } {
  const read = (...args: string[]): string | null => {
    try { return git(args, cwd).trim() } catch { return null }
  }
  const top = read('rev-parse', '--show-toplevel')
  if (top === null || top === '') return { why: 'its folder is not a git checkout' }
  const origin = read('remote', 'get-url', 'origin')
  if (origin === null) return { why: 'its checkout has no origin remote' }
  if (!sharedOrigin(origin)) return { why: 'its origin is not a remote another machine can reach' }
  if (carriesSecret(origin)) return { why: 'its origin URL carries a sign-in' }
  const branch = read('symbolic-ref', '--quiet', '--short', 'HEAD')
  if (branch === null || branch === '') return { why: 'its checkout is not on a branch' }
  if (read('status', '--porcelain', '--untracked-files=no') !== '') return { why: 'its checkout has uncommitted changes' }
  if (read('merge-base', '--is-ancestor', 'HEAD', `refs/remotes/origin/${branch}`) === null) {
    return { why: 'its branch has commits that are not pushed to origin' }
  }
  return { top, prefix: read('rev-parse', '--show-prefix') ?? '', origin, branch }
}

const escape = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** `path` where it stands as a whole path or the start of one, not as part of a longer name. */
const mentions = (path: string): RegExp => new RegExp(`${escape(path)}(?=$|/|\\s|[:'"\`),;\\]]|\\.(?:\\s|$))`, 'gm')

/** The line that names the brief file by its path on this machine. */
const BRIEF_HEADER = /^Your brief, from .+:$/m

/**
 * The prompt as the other host should read it: the checkout's own path becomes
 * the one there, and the line naming the brief file drops the path.
 */
export const portablePrompt = (prompt: string, localTop: string, remoteTop: string): string =>
  prompt.replace(BRIEF_HEADER, 'Your brief:').replace(mentions(localTop), remoteTop)

/** Why a prompt needs files of this machine, or null when it needs none outside the checkout. */
export function promptWhy(prompt: string, localTop: string, localRoots: readonly string[]): string | null {
  const rest = portablePrompt(prompt, localTop, '<checkout>')
  const needs = localRoots.some((root) => root !== '/' && mentions(root).test(rest)) || /(?:^|[\s'"`(=])~\//m.test(rest)
  return needs ? 'its brief or prompt names files on this machine outside the checkout' : null
}

export type RowNeeds = {
  readonly kind: string
  readonly sourceFiles: boolean
  readonly poolSettings: boolean
  readonly env: Readonly<Record<string, string>>
}

/** Why the row's own agent settings keep it on this machine, or null. */
export function agentWhy(needs: RowNeeds): string | null {
  if (needs.kind !== 'claude' && needs.kind !== 'codex') return `a second host runs claude and codex agents, not ${needs.kind}`
  if (needs.sourceFiles) return 'its agent sources a file on this machine'
  if (needs.poolSettings) return 'its pool names a settings file on this machine'
  if (Object.values(needs.env).some((value) => /^(?:\/|~\/)/.test(value))) return 'its agent env names a path on this machine'
  return null
}
