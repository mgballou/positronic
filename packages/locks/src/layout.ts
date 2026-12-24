/**
 * Where each lock lives under `$XDG_STATE_HOME/positronic/machine/locks/`.
 *
 * ```
 * resources/<name>.json      one holder per resource
 * repos/<key>/repo.json      the whole repo
 * repos/<key>/sub-<token>.json   part of the repo: a list of paths
 * repos/<key>/gate.json      held while a repo's locks are read and one added
 * ```
 *
 * `<key>` is a hash of the repo's real path, so every engine that names one
 * checkout, by whatever route, reaches one folder.
 */

import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { isAbsolute, join, posix, resolve } from 'node:path'

import { LockNameRefused } from './errors.js'

/**
 * The machine's lock folder. XDG says a relative `XDG_STATE_HOME` is invalid
 * and is ignored, so it falls back to `~/.local/state` as an unset one does.
 */
export const defaultLocksRoot = (
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = homedir(),
): string => {
  const state = env['XDG_STATE_HOME']
  const base = state !== undefined && isAbsolute(state) ? state : join(home, '.local', 'state')
  return join(base, 'positronic', 'machine', 'locks')
}

/** Loopback endpoints have a host-specific root; remote endpoints pass null for the shared root. */
export const modelServerLocksRoot = (root: string, host: string | null = hostname()): string =>
  join(root, 'model-servers', host === null ? 'shared' : createHash('sha256').update(host).digest('hex').slice(0, 32))

/** The repo's real path when it exists, so a symlink names the same repo. */
export const repoIdentity = (repo: string): string => {
  const absolute = resolve(repo)
  try {
    return realpathSync(absolute)
  } catch {
    return absolute
  }
}

export const repoFolder = (root: string, repo: string): string =>
  join(root, 'repos', createHash('sha256').update(repo).digest('hex').slice(0, 16))

export const REPO_FILE = 'repo.json'
export const GATE_FILE = 'gate.json'
export const SUB_FILE = /^sub-[0-9a-f-]{36}\.json$/
export const subFile = (token: string): string => `sub-${token}.json`

const RESOURCE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

export const resourceFile = (root: string, resource: string): string => {
  if (!RESOURCE.test(resource)) {
    throw new LockNameRefused(resource, 'a resource is letters, digits, dots, dashes and underscores, at most 128')
  }
  return join(root, 'resources', `${resource}.json`)
}

/**
 * A sub-lock path, relative to the repo root, in one spelling: `src/a/`,
 * `./src/a` and `src//a` are all `src/a`. `.` is the whole repo.
 */
export const normalizeSubPath = (path: string): string => {
  if (path.length === 0) throw new LockNameRefused(path, 'a sub-lock path is never empty')
  if (isAbsolute(path)) throw new LockNameRefused(path, 'a sub-lock path is relative to the repo')
  const normal = posix.normalize(path.replaceAll('\\', '/')).replace(/\/+$/, '')
  if (normal === '..' || normal.startsWith('../')) {
    throw new LockNameRefused(path, 'a sub-lock path stays inside the repo')
  }
  return normal === '' ? '.' : normal
}

const within = (inner: string, outer: string): boolean =>
  outer === '.' || inner === outer || inner.startsWith(`${outer}/`)

/** Two path lists overlap when any path of one is, or holds, a path of the other. */
export const pathsOverlap = (a: readonly string[], b: readonly string[]): boolean =>
  a.some((x) => b.some((y) => within(x, y) || within(y, x)))
