import { cp, mkdir, readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { readMetadata, replaceFile } from '@positronic/runtime'

export const releaseRoot = (): string => resolve(import.meta.dirname, '..')

export async function installRelease(folder: string, from?: string, packaged = releaseRoot()): Promise<string> {
  const source = from === undefined ? join(packaged, 'skeleton') : resolve(from)
  const manifest = await readMetadata([packaged], join(packaged, 'package.json'))
  if (manifest === null) throw new Error('Release manifest missing; install a release tarball')
  const version: unknown = (JSON.parse(manifest) as { version?: unknown }).version
  if (typeof version !== 'string') throw new Error('Release version missing')
  // Inspect the chosen source before making any destination files.
  const files = await readdir(source)
  await mkdir(folder, { recursive: true })
  for (const file of files) await cp(join(source, file), join(folder, file), { recursive: true, force: false, errorOnExist: true })
  await replaceFile(join(folder, '.positronic-version'), `${version}\n`)
  return from === undefined ? '' : 'Warning: --from copies a development skeleton; it is not a release install.\n'
}
