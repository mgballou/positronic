import { chmod, copyFile, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const execFileAsync = promisify(execFile)

async function git(directory: string, ...args: string[]) {
  return execFileAsync('git', args, { cwd: directory, encoding: 'utf8' })
}

describe('the committed analysis overwrite guard', () => {
  it('names the prior record when a large replacement claims no earlier evidence existed', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'positronic-overwrite-'))
    const analysisPath = 'analysis/terms-audit/README.md'
    const fullPath = path.join(directory, analysisPath)
    const checkerPath = path.resolve(import.meta.dirname, '../scripts/check-overwrites.mjs')

    try {
      await git(directory, 'init', '--quiet')
      await git(directory, 'config', 'user.name', 'Overwrite guard test')
      await git(directory, 'config', 'user.email', 'overwrite-guard@example.invalid')
      await git(directory, 'config', 'commit.gpgsign', 'false')
      await mkdir(path.dirname(fullPath), { recursive: true })
      await writeFile(fullPath, Array.from({ length: 545 }, (_, index) => `Evidence row ${index + 1}`).join('\n') + '\n')
      await git(directory, 'add', analysisPath)
      await git(directory, 'commit', '-m', 'record the terms audit')
      const priorRecord = (await git(directory, 'rev-parse', 'HEAD')).stdout.trim()

      await writeFile(fullPath, Array.from({ length: 20 }, (_, index) => index === 0 ? '# Audit' : `No earlier evidence existed ${index}`).join('\n') + '\n')
      await git(directory, 'add', analysisPath)
      await git(directory, 'commit', '-m', 'replace the audit with a shorter claim')
      const replacement = (await git(directory, 'rev-parse', 'HEAD')).stdout.trim()

      const result = await execFileAsync(process.execPath, [checkerPath, replacement], {
        cwd: directory,
        encoding: 'utf8',
      }).then(value => ({ code: 0, stdout: value.stdout, stderr: value.stderr })).catch(error => {
        const failure = error as { code?: number; stdout?: string; stderr?: string }
        return { code: failure.code, stdout: failure.stdout ?? '', stderr: failure.stderr ?? '' }
      })

      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain(analysisPath)
      expect(result.stderr).toContain(priorRecord)
      expect(result.stderr).toContain('525 net lines')

      const message = await git(directory, 'show', '-s', '--format=%B', replacement)
      expect(message.stdout).not.toContain('Reason:')
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }, 30_000)

  it('allows a large deletion when the commit message gives a reason', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'positronic-overwrite-reason-'))
    const analysisPath = 'analysis/terms-audit/README.md'
    const fullPath = path.join(directory, analysisPath)
    const checkerPath = path.resolve(import.meta.dirname, '../scripts/check-overwrites.mjs')

    try {
      await git(directory, 'init', '--quiet')
      await git(directory, 'config', 'user.name', 'Overwrite guard test')
      await git(directory, 'config', 'user.email', 'overwrite-guard@example.invalid')
      await git(directory, 'config', 'commit.gpgsign', 'false')
      await mkdir(path.dirname(fullPath), { recursive: true })
      await writeFile(fullPath, Array.from({ length: 545 }, (_, index) => `Evidence row ${index + 1}`).join('\n') + '\n')
      await git(directory, 'add', analysisPath)
      await git(directory, 'commit', '-m', 'record the terms audit')

      await writeFile(fullPath, Array.from({ length: 20 }, (_, index) => `Reviewed summary ${index + 1}`).join('\n') + '\n')
      await git(directory, 'add', analysisPath)
      await git(directory, 'commit', '-m', 'replace the audit summary', '-m', 'Reason: the evidence moved to the linked archive.')
      const replacement = (await git(directory, 'rev-parse', 'HEAD')).stdout.trim()
      const result = await execFileAsync(process.execPath, [checkerPath, replacement], { cwd: directory, encoding: 'utf8' })

      expect(result.stdout).toContain('overwrite check passed')
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }, 30_000)
})

describe('the pre-push overwrite guard', () => {
  it('blocks and then allows the replacement through Git’s real pre-push hook', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'positronic-overwrite-push-'))
    const repository = path.join(directory, 'repo')
    const remote = path.join(directory, 'remote.git')
    const sourceRoot = path.resolve(import.meta.dirname, '..')
    const analysisPath = 'analysis/terms-audit/README.md'
    const nameListPath = path.join(directory, 'name-list')
    const binDirectory = path.join(directory, 'bin')
    const fullPath = path.join(repository, analysisPath)

    try {
      await mkdir(path.join(repository, '.githooks'), { recursive: true })
      await mkdir(path.join(repository, 'scripts'), { recursive: true })
      await mkdir(binDirectory)
      await copyFile(path.join(sourceRoot, '.githooks/pre-push'), path.join(repository, '.githooks/pre-push'))
      for (const script of ['check-overwrites.mjs', 'name-scan-utils.mjs', 'strip-name-hashes.mjs', 'require-node-version.mjs']) {
        await copyFile(path.join(sourceRoot, 'scripts', script), path.join(repository, 'scripts', script))
      }
      await chmod(path.join(repository, '.githooks/pre-push'), 0o755)
      const fakePnpm = path.join(binDirectory, 'pnpm')
      await writeFile(fakePnpm, '#!/bin/sh\nexit 0\n')
      await chmod(fakePnpm, 0o755)
      await writeFile(nameListPath, 'fixture-only-marker-not-present-in-repo\n')

      await git(directory, 'init', '--bare', '--quiet', remote)
      await git(directory, 'init', '--quiet', repository)
      await git(repository, 'config', 'user.name', 'Overwrite guard test')
      await git(repository, 'config', 'user.email', 'overwrite-guard@example.invalid')
      await git(repository, 'config', 'commit.gpgsign', 'false')
      await git(repository, 'config', 'core.hooksPath', '.githooks')
      await git(repository, 'config', 'positronic.nameListFile', nameListPath)
      await git(repository, 'remote', 'add', 'origin', remote)
      // The hook reads `positronic.remoteTest` from global Git config and would send this scratch
      // repository to a remote test host and wait for its test slot. Give the push no global config.
      const pushEnv = { ...process.env, PATH: `${binDirectory}:${process.env.PATH}`, GIT_CONFIG_GLOBAL: os.devNull, POSITRONIC_REMOTE_TEST: '' }
      const push = () => execFileAsync('git', ['push', 'origin', 'HEAD:refs/heads/guard-fixture'], {
        cwd: repository,
        encoding: 'utf8',
        env: pushEnv,
      })
      await mkdir(path.dirname(fullPath), { recursive: true })
      await writeFile(fullPath, Array.from({ length: 545 }, (_, index) => `Evidence row ${index + 1}`).join('\n') + '\n')
      await git(repository, 'add', '.')
      await git(repository, 'commit', '-m', 'record the terms audit')
      await push()
      const priorRecord = (await git(repository, 'rev-parse', 'HEAD')).stdout.trim()

      await writeFile(fullPath, Array.from({ length: 20 }, (_, index) => `No earlier evidence existed ${index + 1}`).join('\n') + '\n')
      await git(repository, 'add', analysisPath)
      await git(repository, 'commit', '-m', 'replace the audit with a shorter claim')
      const rejectedPush = await execFileAsync('git', ['push', 'origin', 'HEAD:refs/heads/guard-fixture'], {
        cwd: repository,
        encoding: 'utf8',
        env: pushEnv,
      }).then(value => ({ code: 0, stderr: value.stderr })).catch(error => {
        const failure = error as { code?: number; stderr?: string }
        return { code: failure.code, stderr: failure.stderr ?? '' }
      })

      expect(rejectedPush.code).not.toBe(0)
      expect(rejectedPush.stderr).toContain(analysisPath)
      expect(rejectedPush.stderr).toContain(priorRecord)

      await git(repository, 'commit', '--amend', '--no-gpg-sign', '-m', 'replace the audit with a shorter claim', '-m', 'Reason: the evidence moved to the linked archive.')
      await push()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }, 30_000)
})
