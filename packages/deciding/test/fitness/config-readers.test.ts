/**
 * §12.6, Proposal 010 rule 8 ("a fitness test fails on a config key with no reader"),
 * and the legacy engine's config readers.
 *
 * Walks the keys of ConfigV1 and searches non-test source files (excluding config.ts)
 * for a reader. Fails if any key has no reader and no explicit allowlist entry with
 * an architectural reason.
 */

import { readdir, readFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

import { ConfigV1 } from '../../src/config.js'

export type SourceFile = {
  readonly path: string
  readonly content: string
}

/**
 * Explicit allowlist for ConfigV1 keys that do not have a reader in non-test source today.
 * Each entry requires an architectural explanation so that unread config is intentional
 * and tracked until consumed or retired.
 */
export const UNREAD_CONFIG_ALLOWLIST: Readonly<Record<string, string>> = {
  version:
    'Schema discriminator literal (version: 1); supplied by the schema itself rather than read by engine consumers',
  agent:
    'Standing agent name and repo path are in PositronicConfigSchema (name/folder); ConfigV1.agent not yet read by daemon',
  zone:
    'Time zone is read from schedule and run records; ConfigV1.zone not yet directly consumed by daemon',
  supersedes:
    'Retired launchd job labels; retirement check across installs is pending implementation',
  budget:
    'Window ceiling and seed rate calibration; integration budgets currently use ConfigIntegrationBudgetSchema',
  harness:
    'Status drop directory; statusline instrument drop reader not yet wired up in Positronic',
  herdr:
    'Herdr session socket and workspace sweep; PositronicConfigSchema.session and CLI manage herdr connections',
  helper:
    'Mechanical prompt helper model and runner config; helper defaults used in deciding/src/helper.ts directly',
  tuning:
    'Loop timing intervals (tick, idleSpan, stallAfter); daemon currently uses constants and flags',
  arms:
    'Independently billed account meters; arms validation is in config.ts but daemon runtime adapter not yet wired',
  workspaceLock:
    'Agent repository git lock coordination; daemon does not yet take workspace repo locks',
  sources:
    'External event sources list; process and directory event sources not yet wired in daemon',
  recovery:
    'Fault recovery table; fault handling currently uses reducer defaults and built-in retry policies',
  ui:
    'UI theme palette, fonts, and density; UI renderer is not yet implemented in Positronic',
}

/** List all top-level keys declared in ConfigV1 schema. */
export function listConfigV1Keys(): readonly string[] {
  return Object.keys(ConfigV1.shape)
}

/** Load non-test source files across apps and packages, excluding config.ts. */
export async function findNonTestSources(repoRoot: string): Promise<readonly SourceFile[]> {
  const result: SourceFile[] = []
  const scanDirs = ['apps', 'packages']

  async function walk(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true })
    for (const entry of entries) {
      const fullPath = join(dir, entry.name)
      if (entry.isDirectory()) {
        const seg = entry.name
        if (
          seg === 'test' ||
          seg === 'tests' ||
          seg === 'node_modules' ||
          seg === 'dist' ||
          seg === 'build' ||
          seg === '.git' ||
          seg === 'guard' ||
          seg === 'coverage'
        ) {
          continue
        }
        await walk(fullPath)
      } else if (entry.isFile()) {
        if (
          (entry.name.endsWith('.ts') ||
            entry.name.endsWith('.js') ||
            entry.name.endsWith('.mjs')) &&
          !entry.name.endsWith('.d.ts') &&
          !entry.name.includes('.test.') &&
          !entry.name.includes('.spec.')
        ) {
          const rel = relative(repoRoot, fullPath)
          // Brief requires excluding config.ts
          if (
            rel === 'packages/deciding/src/config.ts' ||
            rel === 'packages/deciding/src/config.js'
          ) {
            continue
          }
          const content = await readFile(fullPath, 'utf8')
          result.push({ path: rel, content })
        }
      }
    }
  }

  for (const d of scanDirs) {
    const p = join(repoRoot, d)
    await walk(p)
  }
  return result
}

/**
 * Search non-test source files for a reader of the given config key.
 * Matches property access (config.<key>, config?.<key>, config['<key>']),
 * destructuring ({ <key> } = config), and common config identifier prefixes.
 */
export function findConfigKeyReaders(
  key: string,
  sources: readonly SourceFile[],
): readonly string[] {
  const pattern = new RegExp(
    `\\b(?:config|cfg|installConfig|assistantConfig|loadedConfig)\\??\\.${key}\\b` +
      `|\\b(?:config|cfg|installConfig|assistantConfig|loadedConfig)\\s*\\[\\s*['"]${key}['"]\\s*\\]` +
      `|\\{[^}]*\\b${key}\\b[^}]*\\}\\s*=\\s*(?:config|cfg|installConfig|assistantConfig|loadedConfig)\\b`,
  )
  const readers: string[] = []
  for (const file of sources) {
    if (pattern.test(file.content)) {
      readers.push(file.path)
    }
  }
  return readers
}

export type ConfigKeyFitnessResult = {
  readonly key: string
  readonly hasReader: boolean
  readonly readers: readonly string[]
  readonly allowed: boolean
  readonly allowReason?: string
}

export function checkConfigKeysFitness(
  keys: readonly string[],
  sources: readonly SourceFile[],
  allowlist: Readonly<Record<string, string>> = UNREAD_CONFIG_ALLOWLIST,
): {
  readonly valid: boolean
  readonly results: readonly ConfigKeyFitnessResult[]
  readonly unreadUnallowed: readonly string[]
} {
  const results: ConfigKeyFitnessResult[] = []
  const unreadUnallowed: string[] = []

  for (const key of keys) {
    const readers = findConfigKeyReaders(key, sources)
    const hasReader = readers.length > 0
    const allowReason = allowlist[key]
    const allowed = typeof allowReason === 'string' && allowReason.trim().length > 0

    results.push({
      key,
      hasReader,
      readers,
      allowed,
      ...(allowReason ? { allowReason } : {}),
    })

    if (!hasReader && !allowed) {
      unreadUnallowed.push(key)
    }
  }

  return {
    valid: unreadUnallowed.length === 0,
    results,
    unreadUnallowed,
  }
}

describe('ConfigV1 fitness — every key has a reader or an explicit allowlist entry', () => {
  it('verifies every ConfigV1 key has a reader outside config.ts or an explicit allowlist entry', async () => {
    const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url))
    const sources = await findNonTestSources(repoRoot)
    const keys = listConfigV1Keys()

    expect(keys.length).toBeGreaterThan(0)
    const report = checkConfigKeysFitness(keys, sources, UNREAD_CONFIG_ALLOWLIST)

    if (report.unreadUnallowed.length > 0) {
      throw new Error(
        `Config keys with no reader outside config.ts and no allowlist reason: ${report.unreadUnallowed.join(', ')}`,
      )
    }

    expect(report.unreadUnallowed).toEqual([])
    expect(report.valid).toBe(true)
  })

  it('requires a nonempty reason for every allowlist entry', () => {
    for (const [key, reason] of Object.entries(UNREAD_CONFIG_ALLOWLIST)) {
      expect(typeof reason).toBe('string')
      expect(reason.trim().length).toBeGreaterThan(10)
      expect(listConfigV1Keys()).toContain(key)
    }
  })
})

describe('self-tests for config reader fitness check', () => {
  it('self-test: fails with the key name when an unread key is not in the allowlist', () => {
    const fakeSources: readonly SourceFile[] = [
      { path: 'apps/cli/src/dummy.ts', content: 'const port = 3000' },
    ]
    const unreadKey = 'madeUpUnreadKey'
    const report = checkConfigKeysFitness([unreadKey], fakeSources, {})

    expect(report.valid).toBe(false)
    expect(report.unreadUnallowed).toContain(unreadKey)
  })

  it('self-test: passes when an unread key is covered by the allowlist', () => {
    const fakeSources: readonly SourceFile[] = [
      { path: 'apps/cli/src/dummy.ts', content: 'const port = 3000' },
    ]
    const unreadKey = 'madeUpAllowedKey'
    const report = checkConfigKeysFitness([unreadKey], fakeSources, {
      [unreadKey]: 'Documented reason for delayed implementation',
    })

    expect(report.valid).toBe(true)
    expect(report.unreadUnallowed).toEqual([])
  })

  it('self-test: discovers readers in source files without needing an allowlist', () => {
    const fakeSources: readonly SourceFile[] = [
      {
        path: 'apps/cli/src/feature.ts',
        content: 'const enabled = config.newShinyFeature === true',
      },
    ]
    const readers = findConfigKeyReaders('newShinyFeature', fakeSources)
    expect(readers).toEqual(['apps/cli/src/feature.ts'])

    const report = checkConfigKeysFitness(['newShinyFeature'], fakeSources, {})
    expect(report.valid).toBe(true)
    expect(report.unreadUnallowed).toEqual([])
  })
})
