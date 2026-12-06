import type { ArmInstant, ArmReading, ModelCapability } from '../arm.js'
import type {
  AdapterReadiness,
  AdapterStartRequest,
  AdapterStartResult,
  DiscoveredModel,
  IntegrationAdapter,
} from '../integration-adapter.js'

export type AdapterKitScenario = {
  readonly discovery: readonly DiscoveredModel[]
  readonly start: { readonly request: AdapterStartRequest; readonly expected: AdapterStartResult }
  readonly readiness: { readonly observation: string; readonly expected: AdapterReadiness }
  readonly usage: { readonly observation: string; readonly expected: ArmReading | null }
}

export type AdapterKitResult = {
  readonly discovery: readonly ModelCapability[]
  readonly start: AdapterStartResult
  readonly readiness: AdapterReadiness
  readonly usage: ArmReading | null
}

/** Run the four adapter operations against expectations supplied independently of the adapter. */
export const runAdapterKit = async (
  adapter: IntegrationAdapter,
  scenario: AdapterKitScenario,
  now: ArmInstant,
): Promise<AdapterKitResult> => ({
  discovery: (await adapter.discover?.({ now })) ?? [],
  start: await adapter.start(scenario.start.request),
  readiness: adapter.readiness(scenario.readiness.observation),
  usage: adapter.usage(scenario.usage.observation, { now }),
})

export type AdapterFixture = {
  readonly harness: string
  /** Use `not-recorded` when the source does not identify a harness version. */
  readonly version: string
  readonly sourceFile: string
  readonly operation: 'readiness' | 'usage'
  readonly input: { readonly kind: 'screen' | 'command-output'; readonly text: string }
  readonly expected: AdapterReadiness | ArmReading | null
}

export type AdapterFixtureResult = {
  readonly fixture: AdapterFixture
  readonly actual: AdapterReadiness | ArmReading | null
}

/** Replay captured observations through a version-specific adapter. */
export const replayAdapterFixtures = async (
  fixtures: readonly AdapterFixture[],
  adapterFor: (harness: string, version: string) => IntegrationAdapter,
  now: ArmInstant,
): Promise<readonly AdapterFixtureResult[]> =>
  fixtures.map((fixture) => {
    const adapter = adapterFor(fixture.harness, fixture.version)
    const actual =
      fixture.operation === 'readiness'
        ? adapter.readiness(fixture.input.text)
        : adapter.usage(fixture.input.text, { now })
    return { fixture, actual }
  })
