import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { installRelease } from '../src/install-release.js'

test('only the running release is read unless --from is explicit', async () => {
  const root = await mkdtemp(join(tmpdir(), 'positronic-source-'))
  try {
    const pkg = join(root, 'package')
    const checkout = join(root, 'checkout')
    await mkdir(join(pkg, 'skeleton'), { recursive: true })
    await mkdir(checkout)
    await writeFile(join(pkg, 'package.json'), '{"version":"1.2.3"}')
    await writeFile(join(pkg, 'skeleton/source'), 'release')
    await writeFile(join(checkout, 'source'), 'checkout')
    expect(await installRelease(join(root, 'normal'), undefined, pkg)).toBe('')
    expect(await readFile(join(root, 'normal/source'), 'utf8')).toBe('release')
    expect(await readFile(join(root, 'normal/.positronic-version'), 'utf8')).toBe('1.2.3\n')
    expect(await installRelease(join(root, 'dev'), checkout, pkg)).toContain('Warning: --from')
    expect(await readFile(join(root, 'dev/source'), 'utf8')).toBe('checkout')
    await expect(installRelease(join(root, 'bad'), undefined, checkout)).rejects.toThrow('Release manifest missing')
  } finally { await rm(root, { recursive: true, force: true }) }
})
