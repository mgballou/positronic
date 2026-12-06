import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const execFileAsync = promisify(execFile)

// Give the scan a scratch home, XDG directory and Git config, and point the Git setting at
// the same stand-in, so it can never read the real list from this machine's config.
function standInEnv(listPath: string): NodeJS.ProcessEnv {
  const home = path.dirname(listPath)
  return {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, 'xdg'),
    GIT_CONFIG_GLOBAL: path.join(home, 'gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'positronic.nameListFile',
    GIT_CONFIG_VALUE_0: listPath,
    POSITRONIC_NAME_LIST_FILE: listPath,
  }
}

async function runNameScan(listPath: string) {
  try {
    const result = await execFileAsync(process.execPath, ['scripts/check-names.mjs'], {
      cwd: path.resolve(import.meta.dirname, '..'),
      env: standInEnv(listPath),
      encoding: 'utf8',
    })
    return { code: 0, stdout: result.stdout, stderr: result.stderr }
  } catch (error) {
    const result = error as { code?: number; stdout?: string; stderr?: string }
    return { code: result.code, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
  }
}

describe('the repository name guard', () => {
  it('passes with an absent name and reports a matching path', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'positronic-guard-'))
    const listPath = path.join(directory, 'names')
    try {
      await writeFile(listPath, randomUUID())
      const passing = await runNameScan(listPath)
      expect(passing.code).toBe(0)
      expect(passing.stdout).toContain('Name scan passed.')
      // Only the stand-in was read: not the Git setting or the default list on this machine.
      expect(passing.stdout.match(/^Name list read: /gm)).toHaveLength(1)

      await writeFile(listPath, 'package.json')
      const failing = await runNameScan(listPath)
      expect(failing.code).not.toBe(0)
      // A name inside a path is redacted in the log.
      expect(failing.stderr).toContain('Restricted name in path: [listed name]')
      expect(failing.stderr).toContain('Name scan failed: found ')
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }, 20000)
})
