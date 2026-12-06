import { describe, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ModelCatalogSchema } from '@positronic/records'

import { instant } from '../src/primitives.js'
import {
  applyDiscoveryRefresh,
  discoverIntegrationModels,
  discoveryCacheIsFresh,
  DISCOVERY_CACHE_MAX_AGE_MS,
  shouldRefreshAfterUnknownModel,
  type AdapterStartRequest,
  type IntegrationAdapter,
} from '../src/integration-adapter.js'
import { RECORDED_ADAPTER_FIXTURES } from '../src/adapter-kit/recorded.js'
import { replayAdapterFixtures, runAdapterKit, type AdapterKitScenario } from '../src/adapter-kit/fixtures.js'

const NOW = instant(Date.parse('2026-10-01T12:00:00.000Z'))

describe('integration adapter discovery policy', () => {
  it('exposes normalized provider metadata from a recorded discovery reply', async () => {
    const adapter: IntegrationAdapter = {
      discover: async () => [
        {
          id: 'opaque/provider-model:alpha',
          roles: ['task'],
          blocked: false,
          family: 'Nova',
          version: '7.2',
          contextWindow: 200_000,
          price: { inputPerMillionTokens: 3, outputPerMillionTokens: 15 },
        },
        {
          id: 'provider/unclassified-2',
          roles: ['task'],
          blocked: false,
          family: null,
          version: null,
          contextWindow: null,
          price: null,
        },
      ],
      start: async () => ({ runner: 'fixture' }),
      readiness: () => ({ kind: 'ready' }),
      usage: () => null,
    }

    const [model, unpricedModel] = await adapter.discover!({ now: NOW })
    expect(model).toEqual({
      id: 'opaque/provider-model:alpha',
      roles: ['task'],
      blocked: false,
      family: 'Nova',
      version: '7.2',
      contextWindow: 200_000,
      price: { inputPerMillionTokens: 3, outputPerMillionTokens: 15 },
    })
    expect(unpricedModel).toEqual({
      id: 'provider/unclassified-2',
      roles: ['task'],
      blocked: false,
      family: null,
      version: null,
      contextWindow: null,
      price: null,
    })
  })

  it('uses a per-lane fifteen-minute cache boundary', () => {
    const cache = {
      discoveredAt: instant(NOW - DISCOVERY_CACHE_MAX_AGE_MS + 1),
      value: ['m'],
    }
    expect(discoveryCacheIsFresh(cache, NOW)).toBe(true)
    expect(
      discoveryCacheIsFresh(
        { ...cache, discoveredAt: instant(NOW - DISCOVERY_CACHE_MAX_AGE_MS) },
        NOW,
      ),
    ).toBe(false)
  })

  it('keeps the last good list and marks it stale when refresh fails', () => {
    const previous = { discoveredAt: instant(NOW - 1), value: ['known'] }
    expect(applyDiscoveryRefresh(previous, NOW, { kind: 'failure' })).toEqual({
      cache: previous,
      stale: true,
    })
  })

  it('does not invent a last-good list when the first refresh fails', () => {
    expect(applyDiscoveryRefresh(null, NOW, { kind: 'failure' })).toEqual({ cache: null, stale: false })
  })

  it('replaces the cache on success and allows only one unknown-model refresh', () => {
    expect(applyDiscoveryRefresh(null, NOW, { kind: 'success', value: ['new'] })).toEqual({
      cache: { discoveredAt: NOW, value: ['new'] },
      stale: false,
    })
    expect(shouldRefreshAfterUnknownModel(false)).toBe(true)
    expect(shouldRefreshAfterUnknownModel(true)).toBe(false)
  })
})

describe('catalog-backed integration lanes', () => {
  it('resolves a model added only to a lane catalog when the adapter has no list call', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'positronic-catalog-acceptance-'))
    const path = join(directory, 'zai.json')
    try {
      await writeFile(path, JSON.stringify({
        version: 1,
        lane: 'zai',
        models: [{
          id: 'catalog-only-test-model',
          family: 'glm',
          roles: ['opus'],
          source: 'test fixture',
        }],
      }))
      const adapter: IntegrationAdapter = {
        start: async () => ({ runner: 'fixture' }),
        readiness: () => ({ kind: 'ready' }),
        usage: () => null,
      }
      const catalog = ModelCatalogSchema.parse(JSON.parse(await readFile(path, 'utf8')))
      const models = await discoverIntegrationModels(adapter, { now: NOW }, async () =>
        catalog.models.map(({ id, roles, blocked }) => ({
          id,
          roles,
          ...(blocked === undefined ? {} : { blocked }),
        })),
      )
      expect(models.some((model) => model.id === 'catalog-only-test-model')).toBe(true)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
})

describe('recorded adapter fixture runner', () => {
  it('dispatches each recorded observation to the corresponding adapter operation', async () => {
    const readinessInputs: string[] = []
    const usageInputs: string[] = []
    const adapter: IntegrationAdapter = {
      discover: async () => [],
      start: async () => ({ runner: 'fixture' }),
      readiness: (observation) => {
        readinessInputs.push(observation)
        return { kind: 'ready' }
      },
      usage: (observation) => {
        usageInputs.push(observation)
        return null
      },
    }
    const adapterFor = (): IntegrationAdapter => adapter

    const results = await replayAdapterFixtures(RECORDED_ADAPTER_FIXTURES, adapterFor, NOW)
    expect(results).toHaveLength(RECORDED_ADAPTER_FIXTURES.length)
    expect(readinessInputs).toEqual(
      RECORDED_ADAPTER_FIXTURES.filter((fixture) => fixture.operation === 'readiness').map(
        (fixture) => fixture.input.text,
      ),
    )
    expect(usageInputs).toEqual(
      RECORDED_ADAPTER_FIXTURES.filter((fixture) => fixture.operation === 'usage').map(
        (fixture) => fixture.input.text,
      ),
    )
    expect(new Set(RECORDED_ADAPTER_FIXTURES.map((fixture) => fixture.sourceFile)).size).toBe(4)
  })
})

const providerReply = JSON.stringify({
  models: [
    {
      model_ref: 'opaque/provider-model:alpha',
      display_family: 'Nova',
      release: '7.2',
      max_context: 200_000,
      pricing: { input_per_million_tokens: 3, output_per_million_tokens: 15 },
    },
  ],
})
const startRequest = { model: 'nova', cwd: '/repo', args: ['--print'] }
const scenario: AdapterKitScenario = {
  discovery: [
    {
      id: 'opaque/provider-model:alpha',
      roles: ['task'],
      blocked: false,
      family: 'Nova',
      version: '7.2',
      contextWindow: 200_000,
      price: { inputPerMillionTokens: 3, outputPerMillionTokens: 15 },
    },
  ],
  start: { request: startRequest, expected: { runner: 'recorded-runner' } },
  readiness: { observation: 'ready prompt', expected: { kind: 'ready' } },
  usage: { observation: 'unmetered prompt', expected: null },
}

const createSuppliedAdapter = (start: IntegrationAdapter['start']): IntegrationAdapter => {
  const parsedReply: {
    models: readonly {
      model_ref: string
      display_family: string
      release: string
      max_context: number
      pricing: { input_per_million_tokens: number; output_per_million_tokens: number }
    }[]
  } = JSON.parse(providerReply)
  return {
    discover: async () =>
      parsedReply.models.map((model) => ({
        id: model.model_ref,
        roles: ['task'],
        blocked: false,
        family: model.display_family,
        version: model.release,
        contextWindow: model.max_context,
        price: {
          inputPerMillionTokens: model.pricing.input_per_million_tokens,
          outputPerMillionTokens: model.pricing.output_per_million_tokens,
        },
      })),
    start,
    readiness: (observation) =>
      observation === 'ready prompt' ? { kind: 'ready' } : { kind: 'unreadable', detail: observation },
    usage: () => null,
  }
}

describe('independently supplied adapter kit', () => {
  it('checks discovery, start, readiness and usage on a supplied adapter', async () => {
    const startEffect = vi.fn(async (request: AdapterStartRequest) => {
      expect(request).toEqual(startRequest)
      return { runner: 'recorded-runner' }
    })
    const suppliedAdapter = createSuppliedAdapter(startEffect)
    const runAndAssert = async (adapter: IntegrationAdapter): Promise<void> => {
      const actual = await runAdapterKit(adapter, scenario, NOW)
      expect(actual).toEqual({
        discovery: scenario.discovery,
        start: scenario.start.expected,
        readiness: scenario.readiness.expected,
        usage: scenario.usage.expected,
      })
    }

    await runAndAssert(suppliedAdapter)
    expect(startEffect).toHaveBeenCalledExactlyOnceWith(startRequest)

    const wrongAdapter: IntegrationAdapter = {
      ...suppliedAdapter,
      discover: async () => [],
      start: async () => ({ runner: 'wrong-runner' }),
    }
    await expect(runAndAssert(wrongAdapter)).rejects.toThrow()
  })
})
