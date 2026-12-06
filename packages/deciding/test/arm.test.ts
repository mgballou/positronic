import { describe, expect, it } from 'vitest'

import {
  armAdaptersFor,
  armHasRoom,
  capabilityCacheIsFresh,
  capabilityForRole,
  capabilitiesFromAdapter,
  modelForAgent,
  readingIsCompatible,
  spentPct,
} from '../src/arm.js'
import { loadConfig } from '../src/config.js'
import { instant } from '../src/primitives.js'

/** The seam takes epoch milliseconds; the ISO spelling stays for the reader. */
const at = (iso: string) => instant(Date.parse(iso))

const base = {
  version: 1 as const,
  agent: { name: 'assistant', repo: '/tmp/assistant' },
  zone: 'America/New_York',
  lanes: { midnight: { cron: '0 0 * * *', until: '08:00', concurrency: 1 } },
  budget: { windowCeilingPct: 85, dollarsPerAgentMinute: 0.3 },
}

const arm = {
  adapter: 'static' as const,
  meter: {
    kind: 'http' as const,
    endpoint: 'https://example.test/usage',
    credential: 'ANTHROPIC_API_KEY',
  },
  quota: { unit: 'usd' as const, amount: 100 },
  window: { kind: 'calendar-month' as const, day: 1, at: '00:00', zone: 'America/New_York' },
  throttle: { spendPct: 80 },
}

const reading = {
  unit: 'usd' as const,
  spent: 40,
  quota: 100,
  windowStartedAt: at('2026-09-01T00:00:00-04:00'),
  nextResetAt: at('2026-10-01T00:00:00-04:00'),
  readAt: at('2026-09-19T12:00:00-04:00'),
  source: 'test',
}

describe('arm readings', () => {
  it('calculates spend as a percentage of the arm quota', () => {
    expect(spentPct(reading)).toBe(40)
    expect(armHasRoom(reading, 80, at('2026-09-19T13:00:00-04:00'), 'usd')).toBe(true)
  })

  it('rejects a stale or expired reading instead of treating it as room', () => {
    expect(readingIsCompatible(reading, 'usd', at('2026-10-01T00:00:00-04:00'))).toBe(false)
    expect(armHasRoom(reading, 80, at('2026-10-01T00:00:00-04:00'), 'usd')).toBe(false)
  })

  /**
   * The unit check once took the reading's own unit, so it compared a value
   * with itself and could not fail. A meter answering in `aic` for an arm
   * budgeted in `usd` read 40 of 100 as room.
   */
  it('refuses a reading in a unit other than the arm declares', () => {
    const aic = { ...reading, unit: 'aic' as const }
    expect(armHasRoom(aic, 80, at('2026-09-19T13:00:00-04:00'), 'usd')).toBe(false)
  })

  it('chooses the first unblocked capability carrying the requested role', () => {
    expect(
      capabilityForRole(
        [
          { id: 'blocked-strong', roles: ['strong'], blocked: true },
          { id: 'cheap', roles: ['cheap'] },
          { id: 'strong', roles: ['strong'] },
        ],
        'strong',
      )?.id,
    ).toBe('strong')
  })

  it('resolves a role without changing a directly configured model', () => {
    const capabilities = [{ id: 'sonnet-visible', roles: ['strong'] }]
    expect(modelForAgent({ role: 'strong' }, capabilities)?.toString()).toBe('sonnet-visible')
    expect(modelForAgent({ model: 'static-model' }, null)).toBe('static-model')
    expect(modelForAgent({ role: 'missing' }, capabilities)).toBeNull()
  })
})

describe('arm readings', () => {

  it('treats capability cache entries older than fifteen minutes as stale', () => {
    const cache = { discoveredAt: at('2026-09-19T12:00:00.000Z'), capabilities: [] }
    expect(capabilityCacheIsFresh(cache, at('2026-09-19T12:14:59.999Z'))).toBe(true)
    expect(capabilityCacheIsFresh(cache, at('2026-09-19T12:15:00.000Z'))).toBe(false)
  })

  it('supports a static adapter without invoking discovery', async () => {
    const capabilities = [{ id: 'static', roles: ['cheap'] }]
    const discovered = await capabilitiesFromAdapter(
      {
        read: () => Promise.resolve(null),
        capabilities,
        start: () => Promise.resolve({ runner: 'fake' }),
      },
      at('2026-09-19T12:00:00.000Z'),
    )
    expect(discovered).toEqual(capabilities)
  })

  it('maps a static arm to an adapter whose discovery is its declared list', async () => {
    const declared = [
      { id: 'claude-sonnet-5', roles: ['strong'] },
      { id: 'claude-haiku-4-5-20251001', roles: ['cheap'], blocked: true },
    ]
    const adapters = armAdaptersFor({ claude: { ...arm, capabilities: declared } })
    const adapter = adapters['claude']
    expect(adapter?.discover).toBeUndefined()
    expect(
      adapter === undefined
        ? null
        : await capabilitiesFromAdapter(adapter, at('2026-09-19T12:00:00.000Z')),
    ).toEqual(declared)
  })

  it('maps an arm that declares nothing to an empty list, not a missing adapter', async () => {
    const adapter = armAdaptersFor({ claude: arm })['claude']
    expect(adapter).toBeDefined()
    expect(
      adapter === undefined
        ? null
        : await capabilitiesFromAdapter(adapter, at('2026-09-19T12:00:00.000Z')),
    ).toEqual([])
  })
})

describe('arm configuration', () => {
  it('loads an arm and rejects an unknown arm reference', () => {
    const loaded = loadConfig({
      ...base,
      arms: { claude: arm },
      pools: { claude: { concurrency: 1, arm: 'claude' } },
    })
    expect(loaded.kind).toBe('loaded')

    const refused = loadConfig({
      ...base,
      arms: { claude: arm },
      pools: { claude: { concurrency: 1, arm: 'missing' } },
    })
    expect(refused.kind).toBe('refused')
    expect(refused.kind === 'refused' ? refused.why : '').toContain('unknown arm')
  })

  it('refuses an arm whose adapter the registry lacks', () => {
    const refused = loadConfig({
      ...base,
      arms: { claude: { ...arm, adapter: 'anthropic-api' } },
    })
    expect(refused.kind).toBe('refused')
    expect(refused.kind === 'refused' ? refused.why : '').toContain('adapter')
  })

  it('refuses a task agent link whose arm names no configured arm', () => {
    const refused = loadConfig({
      ...base,
      arms: { claude: arm },
      taskAgents: { default: {}, byClass: { code: [{ arm: 'missing', model: 'x' }] } },
    })
    expect(refused.kind).toBe('refused')
    expect(refused.kind === 'refused' ? refused.why : '').toContain(
      'taskAgents.byClass.code[0].arm names unknown arm',
    )
  })

  it('refuses a role link with no arm to discover it on', () => {
    const refused = loadConfig({
      ...base,
      taskAgents: { default: {}, byClass: { code: { role: 'strong' } } },
    })
    expect(refused.kind).toBe('refused')
    expect(refused.kind === 'refused' ? refused.why : '').toContain('needs an arm')
  })
})

describe('arm configuration', () => {

  it('refuses a role a static arm does not declare, or declares only blocked', () => {
    const blocked = { ...arm, capabilities: [{ id: 'm', roles: ['strong'], blocked: true }] }
    for (const declared of [arm, blocked]) {
      const refused = loadConfig({
        ...base,
        arms: { claude: declared },
        taskAgents: { default: {}, byClass: { code: { role: 'strong', arm: 'claude' } } },
      })
      expect(refused.kind).toBe('refused')
      expect(refused.kind === 'refused' ? refused.why : '').toContain('is not declared by arm')
    }
  })

  it('loads a role link on a static arm that declares the role', () => {
    const loaded = loadConfig({
      ...base,
      arms: {
        claude: { ...arm, capabilities: [{ id: 'claude-sonnet-5', roles: ['strong'] }] },
      },
      taskAgents: { default: {}, byClass: { code: { role: 'strong', arm: 'claude' } } },
    })
    expect(loaded.kind).toBe('loaded')
  })

  /**
   * A config written before `arms` gets a `legacy-window` arm from
   * `migrateLegacyBudgetArm` whenever it names pools, which the agent repo's
   * does. The registry has to know that name or every such config is refused.
   */
  it('still loads the legacy arm a pre-arms config migrates into', () => {
    const loaded = loadConfig({ ...base, pools: { claude: { concurrency: 1 } } })
    expect(loaded.kind).toBe('loaded')
    expect(loaded.kind === 'loaded' ? loaded.config.arms?.['legacy']?.adapter : null).toBe(
      'legacy-window',
    )
    const adapters = armAdaptersFor(loaded.kind === 'loaded' ? loaded.config.arms : undefined)
    expect(Object.keys(adapters)).toEqual(['legacy'])
  })

  it('keeps a lane override lower-only', () => {
    const refused = loadConfig({
      ...base,
      arms: { claude: arm },
      taskAgents: { default: { arm: 'claude', throttle: { spendPct: 81 } }, byClass: {} },
    })
    expect(refused.kind).toBe('refused')
  })

  it('does not allow a chain link to mix a role with a concrete model', () => {
    const refused = loadConfig({
      ...base,
      taskAgents: { default: { model: 'static', role: 'strong' }, byClass: {} },
    })
    expect(refused.kind).toBe('refused')
    expect(refused.kind === 'refused' ? refused.why : '').toContain('either a concrete model')
  })
})
