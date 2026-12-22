/**
 * Conflict row T: background job against background job. CI runs only on
 * ready pull requests and pushes to main, and the scheduler names a stable
 * Node path, never a Homebrew Cellar path that an upgrade removes (proposal
 * 007, row T).
 */

import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { stableNode } from '../../src/stable-node.js'

const WORKFLOWS = join(dirname(fileURLToPath(import.meta.url)), '../../../../.github/workflows')

/** Each job of a workflow file, as its own block of lines. */
const jobBlocks = (text: string): string[] =>
  (text.split(/^jobs:\s*$/m)[1] ?? '').split(/^ {2}(?=[\w-]+:\s*$)/m).slice(1)

describe('T: CI checks ready pull requests and main pushes', () => {
  it('skips draft pull requests in every job the check workflow runs', async () => {
    const jobs = jobBlocks(await readFile(join(WORKFLOWS, 'check.yml'), 'utf8'))

    for (const job of jobs.filter(job => !job.includes('name: tag release candidate'))) {
      expect(job).toMatch(/^\s+if:.*pull_request\.draft/m)
    }
    expect(jobs.find(job => job.includes('name: tag release candidate'))).toContain("github.ref == 'refs/heads/main'")
  })

  it('wakes on a draft turning ready, so a ready pull request is checked', async () => {
    const text = await readFile(join(WORKFLOWS, 'check.yml'), 'utf8')

    expect(text).toMatch(/types:\s*\[[^\]]*ready_for_review/)
  })

  it('runs checks on main pushes and only tags after the green check fan-in', async () => {
    const workflow = await readFile(join(WORKFLOWS, 'check.yml'), 'utf8')
    expect(workflow).toContain('push:\n    branches: [main]')
    expect(workflow).toContain('needs: [check]')
    expect(workflow).toContain("github.event_name == 'push' && github.ref == 'refs/heads/main'")
  })
})

describe('T: the scheduler names a stable Node path', () => {
  it('picks the symlink on PATH over the Cellar path it resolves to', async () => {
    const home = await mkdtemp(join(tmpdir(), 'positronic-stable-'))
    try {
      const cellar = join(home, 'Cellar/node/24.0.0/bin/node')
      await mkdir(dirname(cellar), { recursive: true })
      await mkdir(join(home, 'bin'))
      await writeFile(cellar, '')
      await symlink(cellar, join(home, 'bin/node'))

      expect(await stableNode(cellar, { PATH: join(home, 'bin') })).toBe(join(home, 'bin/node'))
    } finally { await rm(home, { recursive: true, force: true }) }
  })

  it('refuses when only the Cellar path reaches the Node it runs', async () => {
    const home = await mkdtemp(join(tmpdir(), 'positronic-stable-'))
    try {
      const cellar = join(home, 'Cellar/node/24.0.0/bin/node')
      await mkdir(dirname(cellar), { recursive: true })
      await writeFile(cellar, '')

      await expect(stableNode(cellar, { PATH: dirname(cellar) })).rejects.toThrow('No stable Node path')
    } finally { await rm(home, { recursive: true, force: true }) }
  })
})
