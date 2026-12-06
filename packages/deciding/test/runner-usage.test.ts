import { describe, expect, it } from 'vitest'

import { runnerSpend } from '../src/calibrate.js'
import { EMPTY_RUN_STATE, reduce } from '../src/event.js'
import type { InstallIdentity, RunnerUsageReading, UsageLedger } from '../src/usage.js'
import { appendUsage, emptyUsageLedger } from '../src/usage.js'
import { costPerPoint, eventId, instant, mins, percent, zone } from '../src/primitives.js'

const AT = instant(1_789_000_000_000)

const install = (agent: string, configPath: string): InstallIdentity => ({
  agent,
  configPath,
})

const reading = (owner: InstallIdentity): RunnerUsageReading => ({
  install: owner,
  runner: 'codex',
  unit: 'percent',
  window: '5h',
  used: 43,
  remaining: 57,
  resetAt: instant(1_789_018_000_000),
  readAt: AT,
  source: 'session JSONL rate_limits',
  unavailableReason: null,
})

describe('runner spend', () => {
  it('does not turn Codex window percentage into dollars', () => {
    expect(runnerSpend('codex', AT)).toEqual({
      kind: 'unmeasured',
      runner: 'codex',
      why: 'Codex exposes percentage windows, not dollar spend',
    })
  })

  it('does not turn pi absence of provider usage into zero dollars', () => {
    expect(runnerSpend('pi', AT)).toEqual({
      kind: 'unmeasured',
      runner: 'pi',
      why: 'pi exposes no readable token or dollar usage',
    })
  })

  it('does not turn Copilot AIC into dollars', () => {
    expect(runnerSpend('copilot', AT)).toEqual({
      kind: 'unmeasured',
      runner: 'copilot',
      why: 'Copilot exposes AIC, not dollar spend',
    })
  })
})

describe('usage ledgers', () => {
  it('keeps two installs on one machine separate', () => {
    const first = install('work-assistant', '/tmp/work/assistant.config.json')
    const second = install('billing-assistant', '/tmp/billing/assistant.config.json')
    const firstLedger = appendUsage(emptyUsageLedger(first), reading(first))
    const secondLedger = appendUsage(firstLedger, reading(second))

    expect(secondLedger).toEqual(firstLedger)
    expect(secondLedger.readings).toHaveLength(1)
    expect(secondLedger.readings[0]?.install).toEqual(first)
  })

  it('accepts a reading for its own install', () => {
    const owner = install('work-assistant', '/tmp/work/assistant.config.json')
    const ledger: UsageLedger = appendUsage(emptyUsageLedger(owner), reading(owner))

    expect(ledger.readings).toEqual([reading(owner)])
  })

  it('does not fold a reading from another config into a run budget', () => {
    const first = install('work-assistant', '/tmp/work/assistant.config.json')
    const second = install('billing-assistant', '/tmp/billing/assistant.config.json')
    const state = EMPTY_RUN_STATE({
      install: first,
      zone: zone('America/New_York'),
      rate: costPerPoint(0.3),
      ceiling: percent(85),
      deadline: null,
      concurrency: 1,
      idleSpan: mins(20),
      refill: false,
      recapWait: mins(10),
    })

    const folded = reduce(state, {
      id: eventId('usage-read'),
      at: AT,
      kind: 'usage.read',
      reading: reading(second),
    })

    expect(folded.usage).toEqual([])
  })

  it('does not fold a reading from another agent at the same config into a run budget', () => {
    const first = install('work-assistant', '/tmp/shared/assistant.config.json')
    const second = install('billing-assistant', '/tmp/shared/assistant.config.json')
    const state = EMPTY_RUN_STATE({
      install: first,
      zone: zone('America/New_York'),
      rate: costPerPoint(0.3),
      ceiling: percent(85),
      deadline: null,
      concurrency: 1,
      idleSpan: mins(20),
      refill: false,
      recapWait: mins(10),
    })

    const folded = reduce(state, {
      id: eventId('usage-read-other-agent'),
      at: AT,
      kind: 'usage.read',
      reading: reading(second),
    })

    expect(folded.usage).toEqual([])
  })
})
