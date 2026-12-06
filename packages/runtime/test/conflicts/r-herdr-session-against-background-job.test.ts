/**
 * Conflict row R: a herdr session against a background job. Tests never touch
 * the live herdr; they run on stubs and scratch homes (proposal 007, row R;
 * the rule is in CLAUDE.md). This guard scans the
 * test sources, so a test that starts the real herdr or reads a live socket
 * fails the suite before it reaches a running pane.
 */

import { readFile, readdir } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../../..')

/** Every test source in the repo, but not stub fixtures, scratch output or this guard. */
const testSources = async (dir = ROOT): Promise<string[]> => {
  const found: string[] = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (['node_modules', '.git', 'dist', 'coverage', 'conflicts', 'fixtures'].includes(entry.name)) continue
    const path = join(dir, entry.name)
    if (entry.isDirectory()) found.push(...(await testSources(path)))
    else if (/\.(test\.ts|ts|mjs)$/.test(entry.name) && /(^|\/)test\//.test(relative(ROOT, path))) found.push(path)
    else if (/\.test\.ts$/.test(entry.name)) found.push(path)
  }
  return found
}

const offenders = async (pattern: RegExp): Promise<string[]> => {
  const bad: string[] = []
  for (const path of await testSources()) {
    if (pattern.test(await readFile(path, 'utf8'))) bad.push(relative(ROOT, path))
  }
  return bad
}

describe('R: tests stay away from the live herdr', () => {
  it('finds the test sources it scans', async () => {
    const names = (await testSources()).map((path) => relative(ROOT, path))

    expect(names).toContain('apps/cli/test/chat.test.ts')
    expect(names).toContain('packages/runtime/test/scope.test.ts')
  })

  it('starts the real herdr from no test', async () => {
    expect(await offenders(/(?:execFileSync|execFile|execSync|exec|spawnSync|spawn)\(\s*['"`]herdr\b/)).toEqual([])
  })

  it('reads no live herdr socket or session folder from a test', async () => {
    expect(await offenders(/(?:homedir\(\)|process\.env\[?\.?['"]?HOME['"]?\]?)[^\n]*herdr/)).toEqual([])
    expect(await offenders(/HERDR_SOCKET_PATH\s*[:=]\s*process\.env/)).toEqual([])
  })

  it('runs the scratch install on a stub herdr that comes first on PATH', async () => {
    const text = await readFile(join(ROOT, 'apps/cli/test/scratch-install.ts'), 'utf8')

    expect(text).toMatch(/for \(const tool of \[[^\]]*'herdr'/)
    expect(text).toMatch(/PATH: `\$\{bin\}:/)
  })
})
