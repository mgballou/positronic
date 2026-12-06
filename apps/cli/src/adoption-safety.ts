import { createHash } from 'node:crypto'
import { lstat, readdir, readlink } from 'node:fs/promises'
import { join } from 'node:path'

import {
  EMPTY_RUN_STATE,
  costPerPoint,
  mins,
  percent,
  replayLines,
  zone,
} from '@positronic/deciding'
import type { RunState } from '@positronic/deciding'
import { readBytes, readText } from '@positronic/runtime'

/** Hash every regular file below a directory, including binary files, and every link by its target. `keep` sees each path relative to `root` and may skip it. */
export async function hashes(root: string, prefix = '', keep: (path: string) => boolean = () => true): Promise<Record<string, string>> {
  const result: Record<string, string> = {}
  const listed = await readdir(join(root, prefix), { withFileTypes: true }).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== 'EACCES') throw error
    throw new Error(`inventory cannot read the folder ${prefix || root} (permission denied); fix: make it readable, or remove it if it is scratch`)
  })
  for (const entry of listed.sort((a, b) => a.name.localeCompare(b.name))) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name
    if (!keep(path)) continue
    if (entry.isDirectory()) Object.assign(result, await hashes(root, path, keep))
    // A link is compared by what it points at, as a copy that keeps links holds it.
    else if (entry.isSymbolicLink()) result[path] = `link ${createHash('sha256').update(await readlink(join(root, path))).digest('hex')}`
    else {
      if (!entry.isFile()) throw new Error(`inventory refuses non-regular file: ${path}`)
      const bytes = await readBytes(join(root, path))
      if (bytes === null) throw new Error(`inventory file disappeared: ${path}`)
      result[path] = createHash('sha256').update(bytes).digest('hex')
    }
  }
  return result
}

/**
 * What a rollback restores from the backup: every file or folder adoption lists except the
 * release marker, which adoption writes itself. `queue` is the folder queue a live instance keeps.
 */
export const ROLLBACK_ITEMS = ['positronic.config.json', 'assistant.config.json', 'queue.json', 'queue', 'skills', 'vault', 'var'] as const

/**
 * The only paths source and backup may disagree on: files a tool rewrites on its own and that
 * rollback never reads. Each rule matches a path relative to the instance; a matching folder
 * is skipped whole. Anything not named here must match byte for byte.
 */
export const GENERATED_RULES: readonly { readonly rule: RegExp; readonly why: string }[] = [
  { rule: /(^|\/)\.DS_Store$/, why: 'macOS Finder metadata' },
  { rule: /(^|\/)__pycache__$|\.pyc$/, why: 'Python bytecode cache' },
  { rule: /(^|\/)\.[^/]*\.swp$/, why: 'editor swap file' },
  { rule: /^var\/(cache|node-compile-cache)$/, why: 'tool and Node compile caches' },
  // At any depth: a process whose TMPDIR points into var/ makes its own (`var/t/tsx-1000`).
  { rule: /^var\/(?:[^/]+\/)*tsx-\d+$/, why: 'tsx compile cache and IPC sockets' },
  // `var/.guard-tmp`, `var/load-tmp-J4P5vL`: a folder a test or tool made for its own scratch, as `mkdtemp` names one.
  // Only directly under `var/`: deeper down, a run folder is `<date>-<lane>`, and a lane may be named `scratch-tmp`.
  { rule: /^var\/\.?[^/]+-tmp(?:-[A-Za-z0-9]{6})?$/, why: 'a temp folder a test or tool made' },
  { rule: /^vault\/\.obsidian\/(workspace[^/]*\.json|cache)$/, why: 'Obsidian window layout and index cache' },
]

export function generated(path: string): boolean {
  return GENERATED_RULES.some(({ rule }) => rule.test(path))
}

type ItemInventory = { readonly kind: 'absent' } | { readonly kind: 'file' | 'folder'; readonly hashes: Record<string, string> }
type Inventory = { readonly items: Record<string, ItemInventory>; readonly omitted: readonly string[] }

const ABSENT: ItemInventory = { kind: 'absent' }

async function kindOf(root: string, item: string): Promise<'absent' | 'file' | 'folder'> {
  const found = await lstat(join(root, item)).then(info => info, error => {
    missing(error)
    return null
  })
  if (found === null) return 'absent'
  if (found.isDirectory()) return 'folder'
  if (found.isFile()) return 'file'
  throw new Error(`inventory refuses non-regular file: ${item}`)
}

/** Hash every rollback item below one root, skipping only generated paths. */
async function rollbackInventory(root: string): Promise<Inventory> {
  const items: Record<string, ItemInventory> = {}
  const omitted: string[] = []
  for (const item of ROLLBACK_ITEMS) {
    const kind = await kindOf(root, item)
    if (kind === 'absent') items[item] = { kind }
    else if (kind === 'file') items[item] = { kind, hashes: await hashes(root, '', path => path === item) }
    else {
      items[item] = {
        kind,
        hashes: await hashes(join(root, item), '', path => {
          if (!generated(`${item}/${path}`)) return true
          omitted.push(`${item}/${path}`)
          return false
        }),
      }
    }
  }
  return { items, omitted }
}

export type BackupProof = {
  /** Files whose bytes matched between source and backup. */
  readonly files: number
  /** Rollback items present in both. */
  readonly items: readonly string[]
  /** Source paths skipped by a generated-file rule. */
  readonly omitted: readonly string[]
}

const RETAKE = 'fix: stop the old owner, take a fresh backup between runs, and run adoption again; nothing was changed'

/**
 * Prove the backup holds every file rollback needs, byte for byte. The source is read
 * twice, before and after the backup, so a source that changes while the proof runs is
 * refused rather than half-compared. Reads only; names paths, never contents.
 */
export async function verifyRollbackInventory(instance: string, backup: string, afterBackupRead: () => Promise<void> = async () => undefined): Promise<BackupProof> {
  const ours = await rollbackInventory(instance)
  const theirs = await rollbackInventory(backup)
  await afterBackupRead()
  const again = await rollbackInventory(instance)

  for (const item of ROLLBACK_ITEMS) {
    const drift = differs(flatten(item, ours.items[item]), flatten(item, again.items[item]), 'second read')
    if (drift !== null) throw new Error(`source changed while the backup was verified: ${drift.path} (${drift.reason}); ${RETAKE}`)
  }

  let files = 0
  const present: string[] = []
  for (const item of ROLLBACK_ITEMS) {
    const mine = ours.items[item] ?? ABSENT
    const yours = theirs.items[item] ?? ABSENT
    if (mine.kind === 'absent' && yours.kind === 'absent') continue
    if (yours.kind === 'absent') throw new Error(`${item} inventory/hash mismatch: ${item} (missing from backup); ${RETAKE}`)
    if (mine.kind === 'absent') throw new Error(`${item} inventory/hash mismatch: ${item} (missing from instance); ${RETAKE}`)
    if (mine.kind !== yours.kind) throw new Error(`${item} inventory/hash mismatch: ${item} (a ${mine.kind} in the instance, a ${yours.kind} in the backup); ${RETAKE}`)
    const difference = differs(mine.hashes, yours.hashes, 'backup')
    if (difference !== null) throw new Error(`${item} inventory/hash mismatch: ${difference.path} (${difference.reason}); ${RETAKE}`)
    files += Object.keys(mine.hashes).length
    present.push(item)
  }
  return { files, items: present, omitted: ours.omitted }
}

function flatten(item: string, inventory: ItemInventory = ABSENT): Record<string, string> {
  if (inventory.kind === 'absent') return {}
  if (inventory.kind === 'file') return inventory.hashes
  return Object.fromEntries(Object.entries(inventory.hashes).map(([path, hash]) => [`${item}/${path}`, hash]))
}

/** The first path whose presence or hash differs, in sorted order. */
function differs(ours: Record<string, string>, theirs: Record<string, string>, other: string): { path: string; reason: string } | null {
  for (const path of [...new Set([...Object.keys(ours), ...Object.keys(theirs)])].sort()) {
    const mine = ours[path]
    const yours = theirs[path]
    if (mine === yours) continue
    return { path, reason: yours === undefined ? `missing from ${other}` : mine === undefined ? `extra in ${other}` : 'hash differs' }
  }
  return null
}

/** Name the first path whose presence or hash differs. Never print file contents. */
export function assertSameHashes(label: string, other: string, ours: Record<string, string>, theirs: Record<string, string>): void {
  const difference = differs(ours, theirs, other)
  if (difference !== null) throw new Error(`${label} inventory/hash mismatch: ${difference.path} (${difference.reason})`)
}

function missing(error: unknown): boolean {
  if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return false
  throw error
}

/** Same default run seed used by the migration shadow check. */
export function adoptionSeed() {
  return EMPTY_RUN_STATE({
    zone: zone('UTC'), rate: costPerPoint(1), ceiling: percent(100), deadline: null,
    concurrency: 1, idleSpan: mins(20), recapWait: mins(10), refill: false,
  })
}

export function replayLog(raw: string): RunState {
  const state = replayLines(raw.split('\n'), adoptionSeed())
  if (state.droppedTail) throw new Error('log replay dropped a malformed record')
  return state
}

async function logFiles(root: string, prefix = ''): Promise<string[]> {
  const directory = join(root, prefix)
  let entries
  try {
    entries = await readdir(directory, { withFileTypes: true })
  } catch (error: unknown) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT' && prefix === 'runs') return []
    throw error
  }
  const files: string[] = []
  for (const entry of entries) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) files.push(...await logFiles(root, relative))
    else if (entry.isFile() && entry.name === 'log.jsonl') files.push(join(root, relative))
  }
  return files
}

export async function replayLogs(stateRoot: string): Promise<void> {
  for (const file of await logFiles(stateRoot, 'runs')) {
    const raw = await readText(file)
    if (raw === null) throw new Error(`engine state log disappeared: ${file}`)
    replayLog(raw)
  }
}
