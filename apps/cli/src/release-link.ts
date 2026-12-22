import { lstat, mkdir, readlink, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { replaceSymlink } from '@positronic/runtime'

export type ReleaseLinkResult = 'updated' | 'absent' | 'regular-file' | 'foreign'

const inside = (path: string, directory: string): boolean => {
  const rel = relative(directory, path)
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))
}

/** The ownership rule `upgrade` and `doctor` share: a link target under this instance's releases. */
export const ownedByInstance = (target: string, home: string, instance: string): boolean =>
  inside(target, join(home, '.local/share/positronic', instance, 'releases'))

/** The instance whose releases hold a link target, or `undefined` for a target outside every releases folder. */
export function instanceOfTarget(target: string, home: string): string | undefined {
  const [instance, folder] = relative(join(home, '.local/share/positronic'), target).split(sep)
  return instance !== undefined && instance !== '..' && folder === 'releases' ? instance : undefined
}

/** Whether two paths reach one file; a path that does not resolve stands for itself. */
export async function sameFile(left: string, right: string): Promise<boolean> {
  const real = (path: string): Promise<string> => realpath(path).catch(() => resolve(path))
  return await real(left) === await real(right)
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
  if (!ownedByInstance(resolved, home, instance)) return 'foreign'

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
