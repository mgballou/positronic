import { execFile } from 'node:child_process'
import { appendFile, cp, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, expect, it } from 'vitest'

import { prepare, put, runName } from '../scripts/migration-shadow-fixture.js'
import { hashes, reconcile } from '../scripts/migration-shadow-guard.js'

const repo = fileURLToPath(new URL('..', import.meta.url))
const script = join(repo, 'scripts/migration-shadow-check.mjs')
const artifacts: string[] = []
type Evidence = {
  outcome: string
  refusal?: string
  elapsedMs: number
  commands: { args: string[]; code: number; stdout: string; elapsedMs: number }[]
  adoption: {
    baseline: Record<string, string>
    reconciliation: { rows: { id: string; kind: string; completion: string | null }[]; state: Record<string, string> }
    schedule: { enabled: number; installed: number; definitions: Record<string, string>; inventory: { enabled: boolean; nextDue: string } }
  }
  probes: { mismatch: string; outcome: string; reason: string }[]
  failedMigration: {
    refusal: string; sourceIntact: boolean; registrationsAfter: string[]; targetState: string; baseline: Record<string, string>; restored: Record<string, string>
  }
  rollback: { restored: Record<string, string>; diagnosis: string; newState: string; sourceAvailable: boolean }
}

async function run(args: string[] = []) {
  const result = await new Promise<{ code: number; stdout: string; stderr: string }>(resolve => {
    execFile(process.execPath, [script, ...args], { cwd: repo, timeout: 55_000 }, (error, stdout, stderr) => {
      resolve({ code: error === null ? 0 : Number(error.code), stdout, stderr })
    })
  })
  const artifact = /Artifact: (.+)\n/.exec(result.stdout)?.[1]
  if (artifact === undefined) throw new Error(`no artifact: ${result.stderr}\n${result.stdout}`)
  expect(artifact.startsWith(join(repo, 'node_modules/.tmp/migration-shadow-'))).toBe(true)
  artifacts.push(dirname(artifact))
  const evidence = JSON.parse(await readFile(artifact, 'utf8')) as Evidence
  return { ...result, evidence }
}

afterEach(async () => {
  await Promise.all(artifacts.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

it('uses the real CLI on copied synthetic input, checks state, refuses mismatches and restores the snapshot', async () => {
  const { code, stdout, stderr, evidence } = await run()
  expect({ code, stderr }).toEqual({ code: 0, stderr: '' })
  expect(stdout).toContain('PASS: rollback restored prior bytes')
  expect(evidence.outcome).toBe('passed')
  expect(evidence.elapsedMs).toBeGreaterThan(0)
  expect(evidence.commands.every(command => command.code === 0 && command.elapsedMs > 0)).toBe(true)
  expect(evidence.commands[0]?.args).toContain('--dry-run')
  expect(evidence.commands[1]?.args).not.toContain('--dry-run')
  expect(evidence.commands.some(command => command.args.includes('status') && command.stdout.includes('completed-row'))).toBe(true)
  expect(evidence.adoption.reconciliation.rows).toEqual([
    { id: 'abandoned-row', kind: 'resolved', completion: 'abandoned' },
    { id: 'completed-row', kind: 'resolved', completion: 'finished' },
    { id: 'pending-row', kind: 'pending', completion: null },
  ])
  expect(evidence.adoption.schedule.enabled).toBe(0)
  expect(evidence.adoption.schedule.installed).toBe(0)
  expect(Object.keys(evidence.adoption.schedule.definitions)).toHaveLength(3)
  expect(evidence.adoption.schedule.inventory.enabled).toBe(true)
  expect(Date.parse(evidence.adoption.schedule.inventory.nextDue)).not.toBeNaN()
  expect(evidence.probes.map(probe => [probe.mismatch, probe.outcome])).toEqual([['hash', 'refused'], ['status', 'refused']])
  expect(evidence.rollback.restored).toEqual(evidence.adoption.baseline)
  expect(evidence.rollback.newState).toBe('absent')
  expect(evidence.rollback.sourceAvailable).toBe(true)
  expect(await readFile(join(evidence.rollback.diagnosis, 'state/inbox/post-adoption.json'), 'utf8')).toContain('preserve for diagnosis')
})

it('rolls back a forced failure after copying: source intact, no target registration or state left', async () => {
  const { code, stdout, stderr, evidence } = await run()
  expect({ code, stderr }).toEqual({ code: 0, stderr: '' })
  expect(stdout).toContain('PASS: forced failure after copy rolled back')
  expect(evidence.failedMigration.refusal).toContain('state inventory/hash mismatch')
  expect(evidence.failedMigration.sourceIntact).toBe(true)
  expect(evidence.failedMigration.restored).toEqual(evidence.failedMigration.baseline)
  expect(Object.keys(evidence.failedMigration.baseline).length).toBeGreaterThan(5)
  expect(evidence.failedMigration.registrationsAfter).toEqual(['other'])
  expect(evidence.failedMigration.targetState).toBe('absent')
  const adoptions = evidence.commands.filter(command => command.args.includes('--adopt') && !command.args.includes('--dry-run'))
  expect(adoptions.some(command => command.args.some(arg => arg.includes('/failed-migration/')))).toBe(true)
})

it.each([
  ['hash', 'state inventory/hash mismatch'],
  ['status', 'row status mismatch'],
])('exits nonzero for a %s mismatch after successful CLI adoption', async (mismatch, reason) => {
  const { code, stderr, evidence } = await run(['--mismatch', mismatch])
  expect(code).toBe(1)
  expect(stderr).toContain(`REFUSED: ${reason}`)
  expect(evidence.outcome).toBe('refused')
  expect(evidence.refusal).toContain(reason)
  expect(evidence.commands.length).toBeGreaterThanOrEqual(4)
  expect(evidence.commands.every(command => command.code === 0)).toBe(true)
})

it('refuses a malformed final committed log record even when all snapshot hashes agree', async () => {
  const parent = join(repo, 'node_modules/.tmp')
  await mkdir(parent, { recursive: true })
  const root = await mkdtemp(join(parent, 'migration-shadow-corrupt-'))
  artifacts.push(root)
  const p = await prepare(root)
  await cp(join(p.source, 'var'), p.state, { recursive: true })
  // Corrupt every snapshot equally: inventory/hash checks alone cannot catch it.
  for (const state of [join(p.source, 'var'), join(p.backup, 'var'), join(p.instance, 'var'), p.state]) {
    await appendFile(join(state, 'runs', runName, 'log.jsonl'), 'not-json\n')
  }
  await put(join(p.instance, '.positronic-version'), '0.1.0\n')
  await expect(reconcile(p, await hashes(p.source))).rejects.toThrow('log replay dropped a malformed record')
})
