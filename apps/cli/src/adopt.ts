import { randomUUID } from 'node:crypto'
import { cp, rm, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, relative } from 'node:path'

import type { ProcessProbe } from '@positronic/locks'
import { createFile, readText } from '@positronic/runtime'
import { claimInstance, registerInstance } from './instance-list.js'
import { assertSameHashes, generated, hashes, replayLogs, verifyRollbackInventory } from './adoption-safety.js'
import type { BackupProof } from './adoption-safety.js'
import { assertDrained, liftOwnedFence, withFenceMutation } from './cutover-fence.js'
import { assertQueuesAdoptable, formatQueueInventory, inventoryQueues } from './adopt-queues.js'
import type { QueueInventory } from './adopt-queues.js'
import { clearStaleFence, ownHolder, raiseFence } from './cutover-marker.js'
import type { FenceRecord } from './cutover-marker.js'

import { validateConfig } from './config-validation.js'
import type { Env } from './control.js'
import { stateDir } from './control.js'
import type { InstallConfig } from './install-config.js'
import { LEGACY_CONFIG, mapLegacyConfig } from './legacy-config.js'
import type { LegacyPathMap } from './legacy-config.js'

/** The hashes of an engine state folder (an instance's `var/`), less its generated paths. */
const stateHashes = (folder: string): Promise<Record<string, string>> => hashes(folder, '', (path) => !generated(`var/${path}`))

/** Copy an instance's `var/` to its state folder. A generated path (a cache, a test's temp folder) is not engine state: it stays behind. */
const copyState = (source: string, state: string): Promise<void> => cp(source, state, {
  // A link is copied as written: a relative one would otherwise point back into the instance.
  recursive: true, errorOnExist: true, force: false, verbatimSymlinks: true,
  filter: (path) => !generated(`var/${relative(source, path)}`),
})

export type InventoryFinding = {
  readonly item: string
  readonly path: string
  readonly present: boolean
}

export type AdoptResult = {
  readonly findings: readonly InventoryFinding[]
  readonly output: string
  readonly adopted: boolean
  /** Legacy config fields with no destination, kept in the original file. */
  readonly unmapped: readonly string[]
  /** The instance's Positronic state folder. */
  readonly state: string
  /** Every directory-queue row, pending row and completion record the preflight found. */
  readonly queues: QueueInventory
  /** What the backup was proved to hold before anything changed. */
  readonly backup: BackupProof
}

export type AdoptOptions = {
  readonly dryRun?: boolean
  /** Where per-lane harness roots go when a legacy config is mapped. */
  readonly home?: string
  readonly env?: Env
  /** A copy of the instance taken between runs: its config must match byte for byte. */
  readonly backup?: string | undefined
  /** Explicit old-root to WSL2-root mappings for legacy machine paths. */
  readonly pathMap?: LegacyPathMap
  /** Process liveness for the owned-lock check; the system's own when left out. */
  readonly probe?: ProcessProbe
  /** Called as the cutover crosses each boundary; a throw there rolls the cutover back. */
  readonly boundary?: (step: CutoverStep) => void | Promise<void>
}

export type CutoverStep = 'fenced' | 'snapshotted' | 'enabled'

const inventoryItems = [
  { item: 'config', path: 'positronic.config.json' },
  { item: 'legacy config', path: LEGACY_CONFIG },
  { item: 'queue', path: 'queue.json' },
  { item: 'skills', path: 'skills' },
  { item: 'vault', path: 'vault' },
  { item: 'engine state', path: 'var' },
  { item: 'release marker', path: '.positronic-version' },
] as const

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch (thrown: unknown) {
    if (typeof thrown === 'object' && thrown !== null && 'code' in thrown && thrown.code === 'ENOENT') return false
    throw thrown
  }
}

/** List the adoption-relevant files and folders without changing the instance. */
export async function inventory(root: string): Promise<InventoryFinding[]> {
  return Promise.all(inventoryItems.map(async ({ item, path }) => ({
    item,
    path,
    present: await exists(join(root, path)),
  })))
}

function parseJson(path: string, raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown
  } catch {
    throw new Error(`${path}: invalid JSON`)
  }
}

type LoadedConfig = { readonly config: InstallConfig; readonly unmapped: readonly string[]; readonly mapped: boolean; readonly path: string; readonly pathMappings: readonly { readonly field: string; readonly destination?: string }[] }

/** The new config if the instance has one, else the legacy config mapped onto it. */
async function loadConfig(root: string, home: string, pathMap?: LegacyPathMap): Promise<LoadedConfig> {
  const configPath = join(root, 'positronic.config.json')
  const configText = await readText(configPath)
  if (configText === null) {
    const legacyText = await readText(join(root, LEGACY_CONFIG))
    if (legacyText === null) throw new Error(`${relative(root, configPath)}: missing config`)
    return { ...mapLegacyConfig(parseJson(LEGACY_CONFIG, legacyText), root, home, pathMap), mapped: true, path: LEGACY_CONFIG }
  }
  if (pathMap !== undefined) throw new Error('path-map: positronic.config.json already exists, so the map cannot apply; fix: drop --path-map, or move positronic.config.json aside to map assistant.config.json')
  try {
    return { config: validateConfig(parseJson(configPath, configText)), unmapped: [], mapped: false, path: 'positronic.config.json', pathMappings: [] }
  } catch (thrown: unknown) {
    throw new Error(`${relative(root, configPath)}: ${thrown instanceof Error ? thrown.message : String(thrown)}`)
  }
}

/** The backup must hold the config byte for byte, then every other file rollback restores. */
async function verifyBackup(root: string, backup: string | undefined, configPath: string): Promise<BackupProof> {
  if (backup === undefined) throw new Error('backup: missing; fix: copy the instance between runs and pass that folder as the backup')
  const [ours, theirs] = await Promise.all([readText(join(root, configPath)), readText(join(backup, configPath))])
  if (ours === null || theirs === null || ours !== theirs) throw new Error(`backup: ${configPath} does not match the instance; fix: take a fresh backup between runs`)
  return await verifyRollbackInventory(root, backup)
}

type PrepareFenceOptions = {
  readonly root: string
  readonly config: InstallConfig
  readonly instance: string
  readonly release: string
  readonly env: Env
  readonly home: string
  readonly existing: string | null
  readonly dryRun: boolean
  readonly probe: ProcessProbe | undefined
}

type PreparedFence = {
  readonly cleared: string | null
  readonly fenceRecord: (FenceRecord & { readonly ownerToken: string }) | null
  readonly ownerToken: string | null
}

async function prepareFence({ root, config, instance, release, env, home, existing, dryRun, probe }: PrepareFenceOptions): Promise<PreparedFence> {
  return await withFenceMutation(instance, env, home, async () => {
    const cleared = dryRun ? null : await clearStaleFence(instance, env, home, probe)
    if (existing === null) await assertDrained(root, instance, env, home, probe)
    await claimInstance(config, home, env)
    if (existing !== null || dryRun) return { cleared, fenceRecord: null, ownerToken: null }

    const ownerToken = randomUUID()
    const sourceState = join(root, 'var')
    const fenceRecord: FenceRecord & { readonly ownerToken: string } = {
      instance, release,
      source: await exists(sourceState) ? await stateHashes(sourceState) : {},
      holder: ownHolder(),
      ownerToken,
    }
    if (!await raiseFence(instance, env, home, fenceRecord)) throw new Error(`cutover refused: another cutover holds the fence for ${instance}; nothing was changed`)
    return { cleared, fenceRecord, ownerToken }
  })
}

function formatProof({ files, items, omitted }: BackupProof): string {
  const shown = omitted.slice(0, 5).join(', ') + (omitted.length > 5 ? `, and ${omitted.length - 5} more` : '')
  const skipped = omitted.length === 0 ? 'no generated paths omitted' : `omitted ${omitted.length} generated path${omitted.length === 1 ? '' : 's'}: ${shown}`
  return `backup: ${files} file${files === 1 ? '' : 's'} match across ${items.join(', ') || 'no items'}; ${skipped}\n`
}

function formatFindings(findings: readonly InventoryFinding[], unmapped: readonly string[]): string {
  return [
    ...findings.map(({ item, path, present }) => `${present ? 'found' : 'missing'} ${item}: ${path}`),
    ...unmapped.map(field => `unmapped ${LEGACY_CONFIG} field: ${field}`),
  ].map(line => `${line}\n`).join('')
}

function formatPathMappings(pathMappings: readonly { readonly field: string; readonly destination?: string }[]): string {
  return pathMappings.map(({ field, destination }) => destination === undefined
    ? `excluded ${LEGACY_CONFIG} path: ${field}\n`
    : `mapped ${LEGACY_CONFIG} path: ${field} -> ${destination}\n`).join('')
}

/**
 * Validate an existing instance, migrate its engine state, and register the adopted release.
 */
export async function adopt(root: string, release: string, options: AdoptOptions = {}): Promise<AdoptResult> {
  if (!release.trim() || /[\r\n]/.test(release)) throw new Error('release must be a non-empty single line')
  const home = options.home ?? homedir()
  const { config, unmapped, mapped, path: configPath, pathMappings } = await loadConfig(root, home, options.pathMap)
  const queues = await inventoryQueues(root, config.lanes.map(lane => lane.name), home)
  assertQueuesAdoptable(queues)
  const backup = await verifyBackup(root, options.backup, configPath)

  const marker = join(root, '.positronic-version')
  const existing = await readText(marker)
  if (existing !== null && existing.trim() !== release) {
    throw new Error(`.positronic-version: already records ${existing.trim()}`)
  }

  const env = options.env ?? process.env
  const state = stateDir(config.name, env, home)
  const findings = await inventory(root)
  const { cleared, fenceRecord, ownerToken } = await prepareFence({
    root, config, instance: config.name, release, env, home, existing,
    dryRun: options.dryRun === true, probe: options.probe,
  })
  const pathReport = formatPathMappings(pathMappings)
  const output = `${cleared === null ? '' : `${cleared}\n`}${formatFindings(findings, unmapped)}${pathReport}${formatQueueInventory(queues)}${formatProof(backup)}state: ${state}\n`
  const result = { findings, output, unmapped, state, queues, backup }
  const sourceState = join(root, 'var')
  const undo: (() => Promise<void>)[] = []

  if (fenceRecord === null || ownerToken === null) return await copyAndRegister(false)
  const ownedFenceRecord = fenceRecord
  const ownedFenceToken = ownerToken
  try {
    await assertDrained(root, config.name, env, home, options.probe, true)
    await options.boundary?.('fenced')
    return await copyAndRegister(true)
  } catch (thrown: unknown) {
    // Reopen the old owner: put back what this run changed, newest first, then lift the fence.
    for (const step of undo.reverse()) await step().catch(() => undefined)
    await liftOwnedFence(config.name, env, home, ownedFenceToken)
    throw thrown
  }

  async function copyAndRegister(fenced: boolean): Promise<AdoptResult> {
    if (await exists(sourceState)) {
      await replayLogs(sourceState)
      if (await exists(state)) {
        const [source, copied] = await Promise.all([stateHashes(sourceState), stateHashes(state)])
        assertSameHashes('state', 'state folder', source, copied)
        await replayLogs(state)
      } else if (options.dryRun !== true) {
        undo.push(() => rm(state, { recursive: true, force: true }))
        await copyState(sourceState, state)
        const [source, copied] = await Promise.all([stateHashes(sourceState), stateHashes(state)])
        assertSameHashes('state', 'state folder', source, copied)
        if (fenced && JSON.stringify(source) !== JSON.stringify(ownedFenceRecord.source)) throw new Error('state inventory/hash mismatch: the source changed after the fence went up')
        await replayLogs(state)
      }
    }
    if (options.dryRun === true) return { ...result, adopted: false }
    if (existing !== null) {
      await registerInstance(config, home, env)
      return { ...result, adopted: false }
    }
    await options.boundary?.('snapshotted')

    if (mapped) {
      if (!await createFile(join(root, 'positronic.config.json'), `${JSON.stringify(config, null, 2)}\n`)) {
        throw new Error('positronic.config.json: written concurrently; fix: run adoption again')
      }
      undo.push(() => rm(join(root, 'positronic.config.json'), { force: true }))
    }
    const created = await createFile(marker, `${release}\n`)
    if (!created) {
      const afterRace = await readText(marker)
      if (afterRace?.trim() !== release) throw new Error('.positronic-version: another release was adopted concurrently')
      await registerInstance(config, home, env)
      // This return does not throw, so the catch above never lifts the fence: lift it here.
      await liftOwnedFence(config.name, env, home, ownedFenceToken)
      return { ...result, adopted: false }
    }
    undo.push(() => rm(marker, { force: true }))
    await options.boundary?.('enabled')
    await registerInstance(config, home, env)
    await liftOwnedFence(config.name, env, home, ownedFenceToken)
    return { ...result, adopted: true }
  }
}
