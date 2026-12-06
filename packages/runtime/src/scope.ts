import { realpath, readdir } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { readText } from './files.js'

export type InstanceScope = { repos: string | readonly string[]; recall: string; vault: string }
export type ReadScope = InstanceScope & { metadata?: readonly string[] }
export type ScopeKey = 'repos' | 'recall' | 'vault' | 'metadata'

export function scopeRoots(scope: ReadScope | undefined, key: ScopeKey): readonly string[] {
  const value = scope?.[key]
  const roots = typeof value === 'string' ? [value] : value
  if (!Array.isArray(roots) || !roots.length || !roots.every(root => typeof root === 'string' && isAbsolute(root))) throw new Error(`scope.${key} is required and must declare absolute roots`)
  return roots
}

async function canonical(path: string): Promise<string> {
  try { return await realpath(path) }
  catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
    const parent = dirname(path)
    if (parent === path) throw error
    return join(await canonical(parent), relative(parent, path))
  }
}

export async function scopedPath(scope: ReadScope | undefined, key: ScopeKey, path: string): Promise<string> {
  const roots = scopeRoots(scope, key)
  const candidate = await canonical(resolve(path))
  for (const root of roots) {
    const remainder = relative(await canonical(resolve(root)), candidate)
    if (!remainder || (remainder !== '..' && !remainder.startsWith(`..${sep}`) && !isAbsolute(remainder))) return candidate
  }
  throw new Error(`Read outside scope.${key} refused: ${path}`)
}

export async function readScopedText(scope: ReadScope | undefined, key: ScopeKey, path: string): Promise<string | null> {
  return readText(await scopedPath(scope, key, path))
}

/** Bootstrap metadata has explicit package, instance or harness authority. */
export async function readMetadata(roots: readonly string[], path: string): Promise<string | null> {
  return readScopedText({ repos: roots, recall: roots[0] ?? '', vault: roots[0] ?? '', metadata: roots }, 'metadata', path)
}

export async function listScopedRepositories(scope: InstanceScope | undefined): Promise<string[]> {
  const roots = scopeRoots(scope, 'repos')
  const repos: string[] = []
  for (const root of roots) {
    const safe = await scopedPath(scope, 'repos', root)
    const entries = await readdir(safe, { withFileTypes: true })
    if (entries.some(entry => entry.name === '.git')) repos.push(safe)
    else for (const entry of entries.filter(entry => entry.isDirectory())) {
      const path = await scopedPath(scope, 'repos', join(safe, entry.name))
      if ((await readdir(path)).includes('.git')) repos.push(path)
    }
  }
  return repos.sort()
}

export function scopeFromEnv(env: Readonly<Record<string, string | undefined>>): InstanceScope {
  const text = env['POSITRONIC_SCOPE']
  if (!text) throw new Error('scope.repos, scope.recall and scope.vault are required through POSITRONIC_SCOPE')
  const scope = JSON.parse(text) as InstanceScope
  for (const key of ['repos', 'recall', 'vault'] as const) scopeRoots(scope, key)
  return scope
}
