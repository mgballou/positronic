import { access, cp, mkdir, chmod, symlink, rm, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { readMetadata } from '@positronic/runtime'

export async function installedRuntime(packaged: string, home: string, name: string): Promise<string> {
  const manifest = await readMetadata([packaged], join(packaged, 'package.json'))
  if (manifest === null) throw new Error('Release manifest missing')
  const version: unknown = (JSON.parse(manifest) as { version?: unknown }).version
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(version)) throw new Error('Invalid release version')
  const destination = join(home, '.local/share/positronic', name, 'releases', version)
  await mkdir(destination, { recursive: true })
  if (await realpath(packaged) === await realpath(destination)) return join(destination, 'bin/positronic.mjs')
  // Persist the bundled runtime rather than schedule an evictable npx cache.
  for (const path of ['bin/positronic.mjs', 'catalogs', 'engine', 'skeleton', 'skills', 'package.json']) {
    if (path === 'catalogs') {
      try {
        await access(join(packaged, path))
      } catch (error) {
        if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') continue
        throw error
      }
    }
    await mkdir(join(destination, path === 'bin/positronic.mjs' ? 'bin' : '.'), { recursive: true })
    await cp(join(packaged, path), join(destination, path), { recursive: true, force: true })
  }
  await chmod(join(destination, 'bin/positronic.mjs'), 0o755)
  await rm(join(destination, 'bin/positronic'), { force: true })
  await symlink('positronic.mjs', join(destination, 'bin/positronic'))
  return join(destination, 'bin/positronic.mjs')
}
