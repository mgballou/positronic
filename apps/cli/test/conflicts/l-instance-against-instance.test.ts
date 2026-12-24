/**
 * Conflict row L, names: instance against instance. The recall
 * root, scheduler labels and the asking skill all hold the instance name, so
 * two installs on one machine keep trust, transcripts, status drops and recall
 * apart (proposal 007, row L). The locks half of row L is
 * in packages/locks.
 */

import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { HARNESSES } from '../../src/install-config.js'
import { scopeEnvironment } from '../../src/instance-scope.js'
import { reconcileJobs } from '../../src/scheduler.js'
import { jobDirectory, jobFiles, jobPrefix } from '../../src/scheduler-files.js'
import { writeSkills } from '../../src/skills.js'
import { folderTrust } from '../../src/trust.js'
import { twoInstances } from './instances.js'

const ready = (): string =>
  JSON.stringify({ result: { agent: { interactive_ready: true, agent_status: 'idle' } } })

describe('L: two instances keep their state apart', () => {
  it('points each instance at the shared harness home for every harness', async () => {
    const two = await twoInstances()
    try {
      for (const harness of HARNESSES) {
        expect(two.nova.roots[harness]).toBe(two.vega.roots[harness])
      }
    } finally { await two.close() }
  })

  it('gives each instance its own recall and vault root in the environment it hands out', async () => {
    const two = await twoInstances()
    try {
      const nova = scopeEnvironment(two.nova)
      const vega = scopeEnvironment(two.vega)

      expect(nova['POSITRONIC_RECALL_ROOT']).not.toBe(vega['POSITRONIC_RECALL_ROOT'])
      expect(nova['POSITRONIC_VAULT_ROOT']).not.toBe(vega['POSITRONIC_VAULT_ROOT'])
    } finally { await two.close() }
  })

  it('trusts one folder in the normal home without using either instance root', async () => {
    const two = await twoInstances()
    try {
      await folderTrust(two.nova, two.home)

      const novaToml = await readFile(join(two.home, '.codex', 'config.toml'), 'utf8')
      expect(novaToml).toContain(JSON.stringify(two.nova.folder))
      expect(novaToml).not.toContain(two.vega.folder)
      expect(two.vega.roots.codex).toBe(join(two.home, '.codex'))
    } finally { await two.close() }
  })
})

describe('L: scheduler labels hold the instance name', () => {
  it('labels every lane job with the instance and refuses a shared label', async () => {
    const two = await twoInstances('night@23:00-07:00')
    try {
      const lane = two.nova.lanes[0]!
      const novaFiles = Object.keys(jobFiles(two.nova, lane, '/stable/node', '/cli.mjs', 'darwin'))
      const vegaFiles = Object.keys(jobFiles(two.vega, lane, '/stable/node', '/cli.mjs', 'darwin'))

      expect(novaFiles).toEqual(['dev.positronic.nova.night.plist'])
      expect(vegaFiles).toEqual(['dev.positronic.vega.night.plist'])
      expect(jobPrefix(two.nova)).not.toBe(jobPrefix(two.vega))
    } finally { await two.close() }
  })

  it('removes only its own stale jobs when it reconciles', async () => {
    const two = await twoInstances('night@23:00-07:00')
    try {
      await reconcileJobs(two.nova, two.home, 'linux', '/stable/node', '/cli.mjs', ready)
      await reconcileJobs(two.vega, two.home, 'linux', '/stable/node', '/cli.mjs', ready)
      two.nova.lanes = []

      await reconcileJobs(two.nova, two.home, 'linux', '/stable/node', '/cli.mjs', ready)

      const left = await readdir(jobDirectory(two.home, 'linux'))
      expect(left.length).toBeGreaterThan(0)
      expect(left.every((file) => file.startsWith(jobPrefix(two.vega)))).toBe(true)
    } finally { await two.close() }
  })
})

describe('L: the asking skill holds the instance name', () => {
  it('writes asking-nova and asking-vega side by side, each aimed at its own session', async () => {
    const two = await twoInstances()
    try {
      const pkg = join(two.home, 'package')
      await mkdir(join(pkg, 'skills/asking-instance'), { recursive: true })
      await writeFile(
        join(pkg, 'skills/asking-instance/SKILL.md'),
        'name: asking-@NAME@\nherdr --session @SESSION@ agent prompt @NAME@ x\n',
      )

      await mkdir(join(pkg, 'skills/roles-instance'), { recursive: true })
      await writeFile(join(pkg, 'skills/roles-instance/SKILL.md'), 'name: roles-@NAME@\n')

      await writeSkills(two.nova, two.home, {}, pkg)
      await writeSkills(two.vega, two.home, {}, pkg)

      const shared = join(two.home, '.agents/skills')
      expect(await readdir(shared)).toEqual(['asking-nova', 'asking-vega', 'roles-nova', 'roles-vega'])
      expect(await readFile(join(shared, 'asking-nova/SKILL.md'), 'utf8')).toContain('--session nova')
      expect(await readFile(join(shared, 'asking-vega/SKILL.md'), 'utf8')).toContain('--session vega')
    } finally { await two.close() }
  })
})
