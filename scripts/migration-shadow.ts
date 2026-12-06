import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cp, mkdir, mkdtemp, readdir, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { performance } from 'node:perf_hooks'

import { readText, replaceFile, repository } from '../packages/runtime/src/index.js'

import { readConfig } from '../apps/cli/src/install-config.js'
import { readInstanceList } from '../apps/cli/src/instance-list.js'
import { jobDirectory, jobFiles } from '../apps/cli/src/scheduler-files.js'
import { paths, prepare, put } from './migration-shadow-fixture.js'
import type { Mismatch, Scenario } from './migration-shadow-fixture.js'
import { hashes, reconcile } from './migration-shadow-guard.js'

const repo = fileURLToPath(new URL('..', import.meta.url))
const cli = join(repo, 'apps/cli/src/bin.ts')
type CommandEvidence = { args: readonly string[]; elapsedMs: number; code: number | null; stdout: string; stderr: string }
type Evidence = { startedAt: string; commands: CommandEvidence[]; [key: string]: unknown }

function cliRun(p: Scenario, args: string[], evidence: Evidence): string {
  const start = performance.now()
  // Deliberately do not inherit provider credentials, Herdr addresses, Node
  // injection flags, or the user's XDG paths. External commands are stubs.
  const result = spawnSync(process.execPath, ['--import', 'tsx', cli, ...args], {
    cwd: repo, encoding: 'utf8', timeout: 30_000,
    env: {
      HOME: p.home, XDG_CONFIG_HOME: join(p.home, '.config'), XDG_DATA_HOME: join(p.home, '.local/share'),
      XDG_STATE_HOME: join(p.home, '.local/state'), XDG_CACHE_HOME: join(p.home, '.cache'),
      PATH: `${p.bin}:${dirname(process.execPath)}`, TZ: 'UTC',
    },
  })
  evidence.commands.push({ args: ['positronic', ...args], elapsedMs: Math.round(performance.now() - start),
    code: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' })
  assert.equal(result.status, 0, `CLI refused ${args.join(' ')}: ${result.stderr ?? result.error?.message}`)
  return result.stdout
}

async function schedules(p: Scenario, evidence: Evidence) {
  const config = await readConfig(p.instance)
  assert(config.lanes.length > 0 && config.lanes.every(lane => lane.on === false), 'all prepared lanes must be disabled')
  const old = JSON.parse((await readText(join(p.source, 'scheduler-inventory.json')))!) as {
    lane: string; enabled: boolean; zone: string; at: string; recurrence: string; nextDue: string
  }
  assert.equal(old.enabled, true, 'old fixture schedule must remain available')
  assert.equal(old.zone, 'UTC')
  assert.equal(old.recurrence, 'daily')
  assert.equal(config.lanes[0]?.name, old.lane)
  assert.equal(config.lanes[0]?.at, old.at)
  const definitions: Record<string, string> = {}
  for (const platform of ['linux', 'darwin'] as const) {
    for (const lane of config.lanes) {
      const files = jobFiles(config, lane, process.execPath, cli, platform, `${p.bin}:${dirname(process.execPath)}`)
      for (const [name, contents] of Object.entries(files)) {
        if (name.endsWith('.timer')) assert(contents.includes(`OnCalendar=*-*-* ${old.at}:00\n`), 'recurrence mismatch')
        if (name.endsWith('.plist')) assert(contents.includes('<key>Hour</key><integer>23</integer><key>Minute</key><integer>0</integer>'), 'recurrence mismatch')
        definitions[`${platform}/${name}`] = contents
        await put(join(p.staged, platform, name), contents)
      }
    }
  }
  assert.equal(cliRun(p, ['schedule', '--folder', p.instance], evidence), 'No lane jobs.\n')
  for (const platform of ['linux', 'darwin'] as const) {
    const installed = await readdir(jobDirectory(p.home, platform)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return []
      throw error
    })
    assert.deepEqual(installed, [], 'disabled schedules must not be installed or enabled')
  }
  const calls = (await readText(p.calls) ?? '').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as unknown)
  assert(calls.every(call => JSON.stringify(call) === JSON.stringify({ name: 'systemctl', args: ['--user', 'daemon-reload'] })),
    'shadow preparation must never enable jobs or contact Herdr')
  return { enabled: 0, installed: 0, inventory: old, recurrence: 'daily 23:00 UTC', definitions, calls,
    note: 'Definitions staged outside scheduler search paths; no scheduler service was exercised.' }
}

async function adopted(p: Scenario, evidence: Evidence) {
  const baseline = await hashes(p.source)
  const machineBefore = await readInstanceList(p.home, { XDG_STATE_HOME: join(p.home, '.local/state') })
  const args = ['init', '--adopt', p.instance, '--backup', p.backup]
  const dry = cliRun(p, [...args, '--dry-run'], evidence)
  assert.deepEqual(await hashes(p.instance), baseline, 'dry run must not change instance')
  assert.deepEqual(await readdir(p.home), ['.local'], 'dry run must not create new home state')
  const real = cliRun(p, args, evidence)
  assert.equal(dry, real, 'dry and real adoption inventories must match')
  assert.equal(await readText(join(p.instance, '.positronic-version')),
    `${(JSON.parse((await readText(join(repo, 'apps/cli/package.json')))!) as { version: string }).version}\n`)
  const machineAfter = await readInstanceList(p.home, { XDG_STATE_HOME: join(p.home, '.local/state') })
  assert(machineAfter.instances.some(instance => instance.name === 'shadow' && instance.folder === p.instance),
    'adoption must register its instance')
  assert(machineAfter.instances.some(instance => instance.name === 'other' && instance.folder.endsWith('/other-instance')),
    'adoption must preserve peer registrations')
  cliRun(p, ['queue', 'check', join(p.instance, 'queue.json')], evidence)
  const schedule = await schedules(p, evidence)
  return { baseline, machineBefore, schedule }
}

async function scenario(root: string, evidence: Evidence, mismatch?: Mismatch) {
  const p = await prepare(root, mismatch)
  const adoptedEvidence = await adopted(p, evidence)
  if (mismatch === 'hash') await replaceFile(join(p.state, 'inbox/note.json'), '{"text":"tampered"}\n')
  const reconciliation = await reconcile(p, adoptedEvidence.baseline)
  const status = JSON.parse(cliRun(p, ['status', '--json', '--folder', p.instance], evidence)) as { rows: unknown[] }
  assert.equal(status.rows.length, 3)
  const externalCalls = (await readText(p.calls) ?? '').trim().split('\n').filter(Boolean)
  const allowed = [
    { name: 'systemctl', args: ['--user', 'daemon-reload'] },
    { name: 'herdr', args: ['--session', 'shadow', 'agent', 'get', 'shadow'] },
  ].map(call => JSON.stringify(call))
  assert(externalCalls.every(call => allowed.includes(call)), 'no start, claim, enable or dispatch command is allowed')
  assert.deepEqual(await hashes(p.state), reconciliation.state, 'read/replay must not append or rewrite state')
  return { p, ...adoptedEvidence, reconciliation, status, externalCalls: externalCalls.map(call => JSON.parse(call) as unknown) }
}

async function rollback(p: Scenario, baseline: Record<string, string>, machineBefore: Awaited<ReturnType<typeof readInstanceList>>) {
  // Add post-adoption writes to show restore really removes divergent state.
  await replaceFile(join(p.instance, 'vault/note.md'), 'Synthetic post-adoption change.\n')
  await put(join(p.state, 'inbox/post-adoption.json'), '{"text":"preserve for diagnosis"}\n')
  const diagnosis = join(p.root, 'diagnosis')
  await cp(p.instance, join(diagnosis, 'instance'), { recursive: true, errorOnExist: true, force: false })
  await cp(p.state, join(diagnosis, 'state'), { recursive: true, errorOnExist: true, force: false })
  // No new scheduler ever ran; the old fixture schedule remains the service
  // of record. Its snapshot is restored byte for byte, including source var/.
  await rm(p.instance, { recursive: true })
  await cp(p.backup, p.instance, { recursive: true, errorOnExist: true, force: false })
  await rm(p.state, { recursive: true })
  await rm(p.staged, { recursive: true })
  await repository('instanceList').write(join(p.machine, 'instances.json'), machineBefore)
  const restored = await hashes(p.instance)
  assert.deepEqual(restored, baseline, 'rollback must restore the prior config, vault, queue and engine state')
  assert.deepEqual(await hashes(p.source), baseline, 'source must remain available unchanged')
  assert.deepEqual(await hashes(p.backup), baseline, 'backup must remain unchanged')
  assert.deepEqual(await readInstanceList(p.home, { XDG_STATE_HOME: join(p.home, '.local/state') }), machineBefore,
    'rollback must restore machine registrations')
  assert.equal(await readText(join(p.state, 'runs/shadow-run/log.jsonl')), null, 'new state must return to absent')
  assert.notDeepEqual(await hashes(join(diagnosis, 'instance')), restored, 'divergent diagnostic copy must be retained')
  return { restored, diagnosis, newState: 'absent', stagedJobs: 'removed', sourceAvailable: true }
}

async function absent(path: string): Promise<boolean> {
  return stat(path).then(() => false, (error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return true
    throw error
  })
}

/**
 * Force a validation failure after the CLI has copied state and registered the
 * target, then roll back. The source must stay intact throughout and no target
 * registration, state copy or staged job may survive.
 */
async function failedMigration(root: string, evidence: Evidence) {
  const p = await prepare(join(root, 'failed-migration'))
  const { baseline, machineBefore } = await adopted(p, evidence)
  const registered = (await readInstanceList(p.home, { XDG_STATE_HOME: join(p.home, '.local/state') })).instances
    .some(instance => instance.name === 'shadow')
  assert(registered, 'the forced failure must happen after the target was registered')
  await replaceFile(join(p.state, 'inbox/note.json'), '{"text":"forced failure"}\n')
  let refusal: string | null = null
  try { await reconcile(p, baseline) } catch (error) { refusal = error instanceof Error ? error.message : String(error) }
  assert(refusal?.includes('state inventory/hash mismatch'), `forced failure must reach the state hash guard; got ${refusal}`)
  assert.deepEqual(await hashes(p.source), baseline, 'the failed check must leave the source untouched')
  const restored = await rollback(p, baseline, machineBefore)
  const after = await readInstanceList(p.home, { XDG_STATE_HOME: join(p.home, '.local/state') })
  assert(!after.instances.some(instance => instance.name === 'shadow'), 'no target registration may remain')
  assert.deepEqual(after.instances.map(instance => instance.name), machineBefore.instances.map(instance => instance.name))
  assert(await absent(p.state) && await absent(p.staged), 'no partial target state or staged job may remain')
  assert(!Object.hasOwn(await hashes(p.instance), '.positronic-version'), 'the release marker must not survive rollback')
  return { refusal, sourceIntact: true, registrationsAfter: after.instances.map(instance => instance.name),
    targetState: 'absent', baseline, restored: restored.restored }
}

async function negativeProbes(root: string, evidence: Evidence) {
  const probes = []
  for (const mismatch of ['hash', 'status'] as const) {
    let refusal: string | null = null
    try { await scenario(join(root, 'probes', mismatch), evidence, mismatch) } catch (error) {
      refusal = error instanceof Error ? error.message : String(error)
    }
    assert(refusal?.includes(mismatch === 'hash' ? 'state inventory/hash mismatch' : 'row status mismatch'),
      `negative ${mismatch} probe must reach its expected guard; got ${refusal}`)
    probes.push({ mismatch, outcome: 'refused', reason: refusal })
    console.log(`PASS: ${mismatch} mismatch refused`)
  }
  return probes
}

async function main() {
  const args = process.argv.slice(2)
  if (args.length !== 0 && !(args.length === 2 && args[0] === '--mismatch' && ['hash', 'status'].includes(args[1]!))) {
    console.error('usage: node scripts/migration-shadow-check.mjs [--mismatch hash|status]')
    process.exitCode = 2
    return
  }
  const start = performance.now()
  const parent = join(repo, 'node_modules/.tmp')
  await mkdir(parent, { recursive: true })
  const root = await mkdtemp(join(parent, 'migration-shadow-'))
  const evidence: Evidence = { startedAt: new Date().toISOString(), commands: [], fixture: root,
    limitations: ['Synthetic fixture only; no production cutover, real harness readiness, live scheduler timing, full night, or owner-only acceptance.'] }
  try {
    const result = await scenario(join(root, 'primary'), evidence, args[1] as Mismatch | undefined)
    evidence.adoption = { ...result, p: paths(result.p.root) }
    console.log('PASS: CLI dry-run/adoption; inventory and SHA-256; completed/abandoned/pending rows; duplicate admission refused')
    console.log('PASS: schedules disabled; source and machine registration preserved')
    evidence.probes = await negativeProbes(root, evidence)
    evidence.failedMigration = await failedMigration(root, evidence)
    console.log('PASS: forced failure after copy rolled back; source intact, no target registration or state left')
    evidence.rollback = await rollback(result.p, result.baseline, result.machineBefore)
    console.log('PASS: rollback restored prior bytes; divergent state retained for diagnosis')
    evidence.outcome = 'passed'
  } catch (error) {
    evidence.outcome = 'refused'
    evidence.refusal = error instanceof Error ? error.message : String(error)
    console.error(`REFUSED: ${String(evidence.refusal)}`)
    process.exitCode = 1
  } finally {
    evidence.elapsedMs = Math.round(performance.now() - start)
    await put(join(root, 'evidence.json'), `${JSON.stringify(evidence, null, 2)}\n`)
    console.log(`Artifact: ${join(root, 'evidence.json')}`)
    console.log(`Elapsed: ${String(evidence.elapsedMs)} ms`)
  }
}

await main()
