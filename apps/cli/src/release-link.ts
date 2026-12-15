import { lstat, mkdir, readlink } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { replaceSymlink } from '@positronic/runtime'

export type ReleaseLinkResult = 'updated' | 'absent' | 'regular-file' | 'foreign'

const inside = (path: string, directory: string): boolean => {
  const rel = relative(directory, path)
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))
}

/** Repoint only a symlink already owned by this instance's releases directory. */
export async function repointReleaseLink(home: string, instance: string, runtime: string): Promise<ReleaseLinkResult> {
  const link = join(home, '.local/bin/positronic')
  let info
  try { info = await lstat(link) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'absent'
    throw error
  }
  if (!info.isSymbolicLink()) return 'regular-file'
  const current = await readlink(link)
  const resolved = resolve(dirname(link), current)
  const releases = join(home, '.local/share/positronic', instance, 'releases')
  if (!inside(resolved, releases)) return 'foreign'

  await mkdir(dirname(link), { recursive: true })
  await replaceSymlink(link, runtime)
  return 'updated'
}

export async function releaseLinkTarget(home: string): Promise<{ kind: 'absent' | 'regular-file' | 'symlink'; target?: string }> {
  const link = join(home, '.local/bin/positronic')
  try {
    const info = await lstat(link)
    if (!info.isSymbolicLink()) return { kind: 'regular-file' }
    return { kind: 'symlink', target: resolve(dirname(link), await readlink(link)) }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'absent' }
    throw error
  }
}
