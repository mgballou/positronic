import { isDeepStrictEqual } from 'node:util'

import { expect } from 'vitest'

import type { AdapterFixture } from '../../src/adapter-kit/fixtures.js'
import { replayAdapterFixtures } from '../../src/adapter-kit/fixtures.js'
import { RECORDED_ADAPTER_FIXTURES } from '../../src/adapter-kit/recorded.js'
import type { HarnessLaunch, HarnessLauncher } from '../../src/adapters/harness.js'
import type { IntegrationAdapter } from '../../src/integration-adapter.js'
import { instant } from '../../src/primitives.js'

export const NOW = instant(Date.parse('2026-10-11T12:00:00.000Z'))

/** A root no harness defaults to, so a start that ignored it would show. */
export const SEPARATE_ROOT = '/srv/positronic/instances/nova/harness-root'

/** The kit's own fixtures for one harness, then that harness's own folder. */
export const fixturesFor = (
  harness: string,
  own: readonly AdapterFixture[],
): readonly AdapterFixture[] => [
  ...RECORDED_ADAPTER_FIXTURES.filter((fixture) => fixture.harness === harness),
  ...own,
]

export type KitVerdict =
  | { readonly kind: 'pass'; readonly replayed: number }
  | { readonly kind: 'fail'; readonly reason: string }

/**
 * **A harness with nothing recorded fails the kit**, rather than passing an
 * empty replay. Otherwise each fixture must read exactly as recorded.
 */
export const kitVerdict = async (
  harness: string,
  fixtures: readonly AdapterFixture[],
  adapter: IntegrationAdapter,
): Promise<KitVerdict> => {
  if (fixtures.length === 0) return { kind: 'fail', reason: `no recorded fixtures for ${harness}` }
  const results = await replayAdapterFixtures(fixtures, () => adapter, NOW)
  const wrong = results.find(({ fixture, actual }) => !isDeepStrictEqual(actual, fixture.expected))
  return wrong === undefined
    ? { kind: 'pass', replayed: results.length }
    : { kind: 'fail', reason: `${wrong.fixture.sourceFile} read as ${JSON.stringify(wrong.actual)}` }
}

/** Replay every fixture through the adapter and hold it to the recorded reading. */
export const expectKitPasses = async (
  fixtures: readonly AdapterFixture[],
  adapter: IntegrationAdapter,
): Promise<void> => {
  expect(fixtures.length).toBeGreaterThan(0)
  const results = await replayAdapterFixtures(fixtures, () => adapter, NOW)
  for (const { fixture, actual } of results) {
    expect({ source: fixture.sourceFile, actual }).toEqual({
      source: fixture.sourceFile,
      actual: fixture.expected,
    })
  }
}

/** A launcher that records what it was asked to start and starts nothing. */
export const recordingLauncher = (): {
  readonly launch: HarnessLauncher
  readonly launches: HarnessLaunch[]
} => {
  const launches: HarnessLaunch[] = []
  return {
    launches,
    launch: async (launch) => {
      launches.push(launch)
      return { runner: `${launch.harness}-recorded` }
    },
  }
}
