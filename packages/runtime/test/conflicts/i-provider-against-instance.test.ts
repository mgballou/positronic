/**
 * Conflict row I: provider against instance. Two instances on one lane are
 * supported with a per-instance spend record, and `doctor` warns until the
 * record exists (proposal 007, row I). Spend goes in through the real CLI
 * (`positronic usage record`), reads back through `positronic budgets`, and
 * lands in the recording instance's own state folder only.
 */

import { execFile } from 'node:child_process'
import { mkdir, readFile, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

import { describe, expect, it } from 'vitest'

import { writeCapabilities } from '../../../../apps/cli/src/capabilities.js'
import { writeSkills } from '../../../../apps/cli/src/skills.js'
import { doctor } from '../../../../apps/cli/src/doctor.js'
import { lanesWithoutOwnSpend, recordLaneSpend } from '../../../../apps/cli/src/lane-spend.js'
import { init } from '../../../../apps/cli/src/install.js'
import { readConfig, writeConfig } from '../../../../apps/cli/src/install-config.js'
import { installFixture } from '../../../../apps/cli/test/install-fixture.js'
import { sharedLane, twoInstancesOnOneAccount } from '../../../../apps/cli/test/conflicts/shared-provider.js'
import { registerInstance } from '../../../../apps/cli/src/instance-list.js'

const execFileAsync = promisify(execFile)
const tsx = resolve('node_modules/.bin/tsx')
const bin = resolve('apps/cli/src/bin.ts')

/** The real CLI entry point, run in a scratch HOME and state home. */
const cli = async (env: Record<string, string>, ...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> => {
  try {
    const { stdout, stderr } = await execFileAsync(tsx, [bin, ...args], { env: { PATH: process.env['PATH'] ?? '', ...env }, encoding: 'utf8', timeout: 30_000 })
    return { code: 0, stdout, stderr }
  } catch (error) {
    const failed = error as { code?: number; stdout?: string; stderr?: string }
    return { code: failed.code ?? 1, stdout: failed.stdout ?? '', stderr: failed.stderr ?? '' }
  }
}

describe('I: two instances on one provider account', () => {
  it('I: each instance keeps its own spend record against a shared lane', async () => {
    const two = await twoInstancesOnOneAccount()
    try {
      // `--at` pins the provider's own timestamp, so a retry repeats the record exactly.
      const at = new Date().toISOString()
      const record = (config: { folder: string }, id: string, amount: number) =>
        cli(two.env, 'usage', 'record', '--folder', config.folder, '--lane', 'work', '--id', id, '--amount', String(amount), '--unit', 'credits', '--at', at)

      // Reading before anything is recorded creates no state folder.
      expect((await cli(two.env, 'budgets', '--folder', two.nova.folder)).code).toBe(0)
      await expect(stat(join(two.env.XDG_STATE_HOME, 'positronic', 'nova', 'readings'))).rejects.toMatchObject({ code: 'ENOENT' })

      expect((await record(two.nova, 'provider-evt-1', 7)).code).toBe(0)
      expect((await record(two.nova, 'provider-evt-1', 7)).code).toBe(0) // a retry of the same provider event
      expect((await record(two.vega, 'provider-evt-2', 3)).code).toBe(0)

      const ledgerOf = (name: string) => join(two.env.XDG_STATE_HOME, 'positronic', name, 'readings/lane-usage/work.jsonl')
      const novaLines = (await readFile(ledgerOf('nova'), 'utf8')).trim().split('\n')
      const vegaLines = (await readFile(ledgerOf('vega'), 'utf8')).trim().split('\n')
      expect(novaLines).toHaveLength(1)
      expect(novaLines[0]).toContain('provider-evt-1')
      expect(vegaLines).toHaveLength(1)
      expect(vegaLines[0]).toContain('provider-evt-2')

      const novaBudgets = await cli(two.env, 'budgets', '--folder', two.nova.folder)
      const vegaBudgets = await cli(two.env, 'budgets', '--folder', two.vega.folder)
      expect(novaBudgets.stdout).toContain('recorded by nova: 7 credits in 1 record')
      expect(novaBudgets.stdout).not.toContain('recorded by vega')
      expect(vegaBudgets.stdout).toContain('recorded by vega: 3 credits in 1 record')
      expect(vegaBudgets.stdout).not.toContain('7 credits')
      // The lane nova does not share shows no spend for either instance.
      expect(novaBudgets.stdout).toMatch(/^solo {2}.*(?<!recorded by nova.*)$/m)

      // An empty amount is refused, not read as zero.
      expect((await cli(two.env, 'usage', 'record', '--folder', two.nova.folder, '--lane', 'work', '--id', 'x', '--amount', '', '--unit', 'credits', '--at', at)).code).toBe(1)

      // A second amount under a used provider id is refused, not added.
      const conflicting = await record(two.nova, 'provider-evt-1', 9)
      expect(conflicting.code).toBe(1)
      expect(await readFile(ledgerOf('nova'), 'utf8')).toBe(`${novaLines[0]}\n`)
    } finally { await two.close() }
  }, 60_000)

  it('I: doctor warns while two instances share one lane with no spend record', async () => {
    const fixture = await installFixture()
    try {
      const { home, folder, pkg, run, ask } = fixture
      expect((await init([], ask(), home, run, pkg, '24.0.0', {})).code).toBe(0)
      const claudeRoot = join(home, 'shared-claude')
      const now = Date.now()
      const nova = await readConfig(folder)
      const withLane = { ...nova, integrations: [sharedLane('work', claudeRoot, now)] }
      await writeConfig(withLane)
      await writeSkills(withLane, home, {}, pkg)
      await writeCapabilities(withLane, home, {})
      // A second instance on the same account, registered as `init` would leave it.
      const vegaFolder = join(home, 'vega-instance')
      const vega = { ...withLane, name: 'vega', session: 'vega', folder: vegaFolder, scope: { repos: [vegaFolder], recall: join(vegaFolder, 'recall'), vault: join(vegaFolder, 'vault') } }
      await mkdir(vegaFolder, { recursive: true })
      await writeConfig(vega)
      await registerInstance(vega, home, {})

      const warned = await doctor(folder, home, run, pkg, {})
      expect(warned.stdout).toMatch(/^warn lane spend: lane work shares its provider account with vega \(work\), and nova keeps no readable spend record/m)
      expect(warned.stdout).toContain(`fix: record spend for each shared lane: '${nova.runtime}' usage record --folder '${folder}'`)
      expect(warned.code).toBe(0) // a warning does not fail doctor
      expect(await lanesWithoutOwnSpend(withLane, home, {})).toHaveLength(1)

      await recordLaneSpend(withLane, { lane: 'work', sourceEventId: 'provider-evt-1', amount: 0, unit: 'credits', at: now }, home, {})
      expect((await doctor(folder, home, run, pkg, {})).stdout).toContain('green lane spend')
    } finally { await fixture.close() }
  }, 60_000)

  it('I: a lane is matched on its own harness root, not on another root it also declares', async () => {
    const two = await twoInstancesOnOneAccount()
    try {
      const shared = join(two.home, 'shared-codex')
      const elsewhere = join(two.home, 'other-claude')
      await mkdir(shared, { recursive: true })
      await mkdir(elsewhere, { recursive: true })
      const lane = (claude: string) => ({ ...sharedLane('cx', claude, Date.now()), harness: 'codex' as const, configRoots: { claude, codex: shared } })
      const nova = { ...two.nova, integrations: [lane(elsewhere)] }
      const vega = { ...two.vega, integrations: [{ ...lane(join(two.home, 'vega-claude')) }] }
      await writeConfig(nova)
      await writeConfig(vega)
      expect(await lanesWithoutOwnSpend(nova, two.home, two.env)).toHaveLength(1)
    } finally { await two.close() }
  }, 30_000)
})
