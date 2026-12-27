import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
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
    })
    return { code: 0, stdout: result.stdout, stderr: result.stderr }
  } catch (error) {
    const result = error as { code?: number; stdout?: string; stderr?: string }
    return { code: result.code, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
  }
}

async function runGitIgnoreScanProbe() {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'positronic-name-scan-'))
  const repo = path.join(directory, 'repo')
  const probe = 'name-scan-probe-8e77'
  const listPath = path.join(directory, 'names')
  const scriptPath = path.join(repo, 'scripts', 'check-names.mjs')
  const utilsPath = path.join(repo, 'scripts', 'name-scan-utils.mjs')

  const runScan = async (environment: NodeJS.ProcessEnv = {}) => {
    try {
      const result = await execFileAsync(process.execPath, [scriptPath], {
        cwd: repo,
        env: { ...standInEnv(listPath), ...environment },
      })
      return { code: 0, stdout: result.stdout, stderr: result.stderr }
    } catch (error) {
      const result = error as { code?: number; stdout?: string; stderr?: string }
      return { code: result.code, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
    }
  }

  try {
    await mkdir(path.dirname(scriptPath), { recursive: true })
    await writeFile(
      scriptPath,
      await readFile(new URL('../scripts/check-names.mjs', import.meta.url), 'utf8'),
    )
    await writeFile(
      utilsPath,
      await readFile(new URL('../scripts/name-scan-utils.mjs', import.meta.url), 'utf8'),
    )
    await execFileAsync('git', ['init', '--quiet'], { cwd: repo })
    await writeFile(path.join(repo, '.gitignore'), 'ignored-store/\ncoverage/\n')
    await mkdir(path.join(repo, 'ignored-store'))
    await writeFile(path.join(repo, 'ignored-store', `${probe}.txt`), probe)
    await writeFile(path.join(repo, 'ignored-store', 'target.txt'), probe)
    await symlink('ignored-store/target.txt', path.join(repo, 'ignored-link.txt'))
    await mkdir(path.join(repo, 'coverage'))
    await writeFile(path.join(repo, 'coverage', 'tracked.txt'), 'safe')
    await writeFile(path.join(repo, 'tracked.txt'), 'safe')
    await symlink('tracked.txt', path.join(repo, 'tracked-link.txt'))
    await writeFile(listPath, probe)
    await execFileAsync(
      'git',
      ['add', '.gitignore', 'tracked.txt', 'tracked-link.txt', 'ignored-link.txt'],
      { cwd: repo },
    )
    await execFileAsync('git', ['add', '-f', 'coverage/tracked.txt'], { cwd: repo })

    const ignoredResult = await runScan()
    await writeFile(path.join(repo, 'tracked.txt'), probe)
    await writeFile(path.join(repo, 'coverage', 'tracked.txt'), probe)
    const trackedResult = await runScan()
    await rm(path.join(repo, 'tracked-link.txt'))
    await symlink(probe, path.join(repo, 'tracked-link.txt'))
    const symlinkResult = await runScan()
    await writeFile(path.join(repo, '.gitignore'), 'ignored-store/\ncoverage/\nscripts/\n')
    const emptyListResult = await runScan()

    const gitBin = path.join(directory, 'git-bin')
    const gitShim = path.join(gitBin, 'git')
    await mkdir(gitBin)
    await writeFile(
      gitShim,
      `#!/bin/sh\nif [ \"$1 $2 $3\" = \"ls-files --cached --others\" ]; then\n  printf '.gitignore\\0scripts/check-names.mjs\\0'\nelif [ \"$1 $2 $3\" = \"ls-files --cached -z\" ]; then\n  printf '.gitignore\\0scripts/check-names.mjs\\0tracked.txt\\0'\nelse\n  exec /usr/bin/git \"$@\"\nfi\n`,
    )
    await chmod(gitShim, 0o755)
    const incompleteListResult = await runScan({ PATH: `${gitBin}:${process.env.PATH}` })
    return { ignoredResult, trackedResult, symlinkResult, emptyListResult, incompleteListResult }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

function expectGitIgnoreScanProbeResults(
  results: Awaited<ReturnType<typeof runGitIgnoreScanProbe>>,
) {
  expect(results.ignoredResult.code, results.ignoredResult.stderr).toBe(0)
  expect(results.trackedResult.code).not.toBe(0)
  expect(results.trackedResult.stderr).toContain('Restricted name in contents: tracked.txt')
  expect(results.trackedResult.stderr).toContain('Restricted name in contents: coverage/tracked.txt')
  expect(results.symlinkResult.stderr).toContain('Restricted name in contents: tracked-link.txt')
  expect(results.emptyListResult.code).not.toBe(0)
  expect(results.emptyListResult.stderr).toContain('Git did not list the name-scan entrypoint')
  expect(results.incompleteListResult.code).not.toBe(0)
  expect(results.incompleteListResult.stderr).toContain('Git omitted a tracked path')
}

describe('the M1 check workflow', () => {
  it('runs the restricted-name check once, on GitHub-hosted runners only', async () => {
    const check = await readFile(new URL('../.github/workflows/check.yml', import.meta.url), 'utf8')
    const sharedJobs = await readFile(new URL('../.github/workflows/check-jobs.yml', import.meta.url), 'utf8')
    const workflow = check + sharedJobs
    expect(check).toContain('uses: ./.github/workflows/check-jobs.yml')
    const packageJson = JSON.parse(
      await readFile(new URL('../package.json', import.meta.url), 'utf8'),
    ) as { scripts: { check: string } }

    // A public repository must never run a pull request's code on a self-hosted machine.
    const runners = [...workflow.matchAll(/runs-on: (.+)/g)].map((match) => match[1])
    expect(runners.length).toBeGreaterThan(0)
    expect(new Set(runners)).toEqual(new Set(['ubuntu-latest']))
    expect(workflow).not.toContain('vars.CI_RUNNER_LABELS')
    expect(workflow).toContain('timeout-minutes: 30')
    expect(workflow).toContain('cancel-in-progress: true')
    // The static job runs the name scan; the Vitest shards and the fan-in never do.
    expect(workflow.split('node scripts/check-names.mjs').length - 1).toBe(1)
    // Every job writes the list from the secret into the runner's temp folder.
    expect(workflow).toContain('POSITRONIC_NAME_LIST_CONTENT: ${{ secrets.POSITRONIC_NAME_LIST_CONTENT }}')
    expect(workflow).toContain('printf \'%s\\n\' "$POSITRONIC_NAME_LIST_CONTENT" > "$list"')
    expect(workflow).not.toContain('POSITRONIC_NAME_LIST_FILE: ${{ runner.temp }}')
    expect(packageJson.scripts['check:tasks']).toContain('node scripts/check-names.mjs')
  })

  // Slowest recorded run: 8.423s (2026-10-17); 25s is about 3x.
  it('scans the last name in CI-written lists, including literal suffixes and CRLF', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'positronic-name-list-'))
    const listPath = path.join(directory, 'names')
    try {
      for (const [format, names] of [
        ['%s\\n', 'absent-first-name\npnpm-workspace.yaml'],
        ['%s\\\\n', 'absent-first-name\npnpm-workspace.yaml'],
        ['%s\\n', 'absent-first-name\r\npnpm-workspace.yaml'],
      ]) {
        const { stdout } = await execFileAsync(
          '/usr/bin/printf',
          [format, names],
          { cwd: directory, encoding: 'utf8', maxBuffer: 1024 },
        )
        await writeFile(listPath, stdout)

        const result = await runNameScan(listPath)
        expect(result.code).not.toBe(0)
        // A name inside a path is redacted in the log.
        expect(result.stderr).toContain('Restricted name in path: [listed name]')
        expect(result.stderr).not.toContain('Restricted name in path: pnpm-workspace.yaml')
      }
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }, 25_000)

  it('skips Git-ignored paths but still scans tracked files', async () => {
    expectGitIgnoreScanProbeResults(await runGitIgnoreScanProbe())
  }, 20_000)

  it('fails loudly when the configured name list is empty or missing', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'positronic-name-list-'))
    const emptyPath = path.join(directory, 'empty')
    try {
      await writeFile(emptyPath, '')
      for (const [listPath, message] of [
        [emptyPath, 'the configured name-list file has no names'],
        [path.join(directory, 'missing'), 'the configured name-list file cannot be read'],
      ]) {
        const result = await runNameScan(listPath)
        expect(result.code).not.toBe(0)
        expect(result.stderr).toContain(message)
      }
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('skips the ignored local pnpm store during the restricted-name scan', async () => {
    const directory = path.resolve(import.meta.dirname, '..', '.pnpm-store', `scan-fixture-${process.pid}`)
    const marker = `local-store-marker-${process.pid}-${Date.now()}`
    const listDirectory = await mkdtemp(path.join(os.tmpdir(), 'positronic-name-list-'))
    const listPath = path.join(listDirectory, 'names')
    try {
      await mkdir(directory, { recursive: true })
      await writeFile(path.join(directory, 'fixture.txt'), marker)
      await writeFile(listPath, marker)

      const result = await runNameScan(listPath)
      expect(result.code).toBe(0)
      expect(result.stderr).toBe('')
    } finally {
      await rm(directory, { recursive: true, force: true })
      await rm(listDirectory, { recursive: true, force: true })
    }
  })
})
