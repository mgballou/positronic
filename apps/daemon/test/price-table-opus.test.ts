import { describe, expect, it } from 'vitest'

import type { Spend, TokenSums } from '../../../packages/deciding/src/index.js'
import { instant } from '../../../packages/deciding/src/index.js'
import {
  CACHE_READ_MULTIPLE,
  CACHE_WRITE_1H_MULTIPLE,
  CACHE_WRITE_5M_MULTIPLE,
  NO_USAGE,
  PRICES,
  plusUsage,
  priceUsage,
  rateFor,
  spendOf,
} from '../src/price-table-opus.js'

const OPUS = 'claude-opus-5'
const OPUS_5_5 = 'claude-opus-5-5'
const OPUS_5_6 = 'claude-opus-5-6'
const SONNET_5 = 'claude-sonnet-5'
const SONNET_5_5 = 'claude-sonnet-5-5'
const SONNET_5_6 = 'claude-sonnet-5-6'
const MILLION = 1_000_000
const AT = instant(1_796_000_000_000)

const usage = (parts: Partial<TokenSums>): TokenSums => ({ ...NO_USAGE, ...parts })

const priceOf = (model: string, u: TokenSums): number => {
  const priced = priceUsage(model, u)
  if (priced.kind !== 'priced') throw new Error(`${model} is unpriced`)
  return priced.dollars
}

/* The formula every row was priced by before a row could state its own cache
   read, written out again so that a change to it shows up here. */
const byTheMultiples = (model: string, u: TokenSums): number => {
  const rate = PRICES[model]
  if (rate === undefined) return Number.NaN
  return (
    (u.inputTokens * rate.input +
      u.cacheReadTokens * rate.input * 0.1 +
      u.cacheWrite5mTokens * rate.input * 1.25 +
      u.cacheWrite1hTokens * rate.input * 2 +
      u.outputTokens * rate.output) /
    MILLION
  )
}

/* A seeded generator, so the sweep below is the same 500 usage blocks on every run. */
function usages(count: number, seed: number): TokenSums[] {
  let state = seed >>> 0
  const next = (): number => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0
    return state % 10_000_001
  }
  return Array.from({ length: count }, () => ({
    inputTokens: next(),
    outputTokens: next(),
    cacheReadTokens: next(),
    cacheWrite5mTokens: next(),
    cacheWrite1hTokens: next(),
  }))
}

describe('Opus 5.5 reads its cache at a twentieth of input, and the multiple would double it', () => {
  it('prices Opus 5.5 input at four dollars a million and output at twenty', () => {
    expect(rateFor(OPUS_5_5)).toMatchObject({ input: 4, output: 20 })
    expect(priceOf(OPUS_5_5, usage({ inputTokens: MILLION }))).toBeCloseTo(4, 10)
    expect(priceOf(OPUS_5_5, usage({ outputTokens: MILLION }))).toBeCloseTo(20, 10)
  })

  it('charges twenty cents for a million cache reads', () => {
    expect(priceOf(OPUS_5_5, usage({ cacheReadTokens: MILLION }))).toBeCloseTo(0.2, 10)
  })

  it('would have charged forty cents with a tenth of input, which is the trap', () => {
    expect(byTheMultiples(OPUS_5_5, usage({ cacheReadTokens: MILLION }))).toBeCloseTo(0.4, 10)
  })

  it('still charges five dollars for a million five-minute writes', () => {
    expect(priceOf(OPUS_5_5, usage({ cacheWrite5mTokens: MILLION }))).toBeCloseTo(5, 10)
  })

  it('still charges eight dollars for a million one-hour writes', () => {
    expect(priceOf(OPUS_5_5, usage({ cacheWrite1hTokens: MILLION }))).toBeCloseTo(8, 10)
  })

  it('prices one real-shaped call at each column its own rate', () => {
    /* 2 × $4 + 58,440 × $0.20 + 715 × $8 + 762 × $20, per million. */
    const call = usage({ inputTokens: 2, cacheReadTokens: 58_440, cacheWrite1hTokens: 715, outputTokens: 762 })
    expect(priceOf(OPUS_5_5, call)).toBeCloseTo(0.032_656, 8)
  })

  it('is not read as Opus 5, with or without a date suffix', () => {
    expect(rateFor(OPUS_5_5)).not.toEqual(rateFor(OPUS))
    expect(rateFor('claude-opus-5-5-20260922')).toEqual(rateFor(OPUS_5_5))
  })

  it('shares its stated cache read only with Sonnet in the 5.5 and 5.6 versions', () => {
    expect(
      Object.entries(PRICES)
        .filter(([, rate]) => rate.cacheRead !== undefined)
        .map(([model]) => model)
        .sort(),
    ).toEqual([OPUS_5_5, OPUS_5_6, SONNET_5_5, SONNET_5_6].sort())
  })

  it('adds over any two usage blocks, like every other row', () => {
    const blocks = usages(200, 7)
    for (let i = 0; i + 1 < blocks.length; i += 2) {
      const a = blocks[i]!
      const b = blocks[i + 1]!
      const together = priceOf(OPUS_5_5, plusUsage(a, b))
      const apart = priceOf(OPUS_5_5, a) + priceOf(OPUS_5_5, b)
      expect(Math.abs(together - apart)).toBeLessThan(1e-9)
    }
  })
})

describe('Claude 5.6 keeps the 5.5 rates', () => {
  it('prices Opus 5.6 at the Opus 5.5 rates', () => {
    expect(rateFor(OPUS_5_6)).toEqual(rateFor(OPUS_5_5))
  })

  it('prices Sonnet 5.6 at the Sonnet 5.5 rates', () => {
    expect(rateFor(SONNET_5_6)).toEqual(rateFor(SONNET_5_5))
  })
})

describe('Sonnet 5 and 5.5 are priced at the published $2 in and $10 out', () => {
  /* https://platform.claude.com/docs/en/about-claude/pricing, read 2026-12-03. */
  it('prices a million of each Sonnet 5.5 column as the pricing page lists it', () => {
    expect(priceOf(SONNET_5_5, usage({ inputTokens: MILLION }))).toBeCloseTo(2, 10)
    expect(priceOf(SONNET_5_5, usage({ cacheWrite5mTokens: MILLION }))).toBeCloseTo(2.5, 10)
    expect(priceOf(SONNET_5_5, usage({ cacheWrite1hTokens: MILLION }))).toBeCloseTo(4, 10)
    expect(priceOf(SONNET_5_5, usage({ cacheReadTokens: MILLION }))).toBeCloseTo(0.1, 10)
    expect(priceOf(SONNET_5_5, usage({ outputTokens: MILLION }))).toBeCloseTo(10, 10)
  })

  it('prices a million of each Sonnet 5 column as the pricing page lists it', () => {
    expect(priceOf(SONNET_5, usage({ inputTokens: MILLION }))).toBeCloseTo(2, 10)
    expect(priceOf(SONNET_5, usage({ cacheWrite5mTokens: MILLION }))).toBeCloseTo(2.5, 10)
    expect(priceOf(SONNET_5, usage({ cacheWrite1hTokens: MILLION }))).toBeCloseTo(4, 10)
    expect(priceOf(SONNET_5, usage({ cacheReadTokens: MILLION }))).toBeCloseTo(0.2, 10)
    expect(priceOf(SONNET_5, usage({ outputTokens: MILLION }))).toBeCloseTo(10, 10)
  })
})

describe('the default path: every other row is priced exactly as the multiples priced it', () => {
  it('keeps the documented multiples', () => {
    expect([CACHE_READ_MULTIPLE, CACHE_WRITE_5M_MULTIPLE, CACHE_WRITE_1H_MULTIPLE]).toEqual([0.1, 1.25, 2])
  })

  it('prices Opus 5 cache reads at a tenth of input, to the bit', () => {
    expect(priceOf(OPUS, usage({ cacheReadTokens: MILLION }))).toBe(byTheMultiples(OPUS, usage({ cacheReadTokens: MILLION })))
    expect(priceOf(OPUS, usage({ cacheReadTokens: MILLION }))).toBeCloseTo(0.5, 10)
  })

  it('matches the old formula under === for every other row over 500 usage blocks', () => {
    const cacheOverrides = new Set([OPUS_5_5, OPUS_5_6, SONNET_5_5, SONNET_5_6])
    const others = Object.keys(PRICES).filter((model) => !cacheOverrides.has(model))
    expect(others.length).toBeGreaterThan(0)
    for (const u of usages(500, 2_026)) {
      for (const model of others) expect(priceOf(model, u)).toBe(byTheMultiples(model, u))
    }
  })
})

describe('an unpriced model reports unpriced, never zero', () => {
  it('names the model it has no rate for', () => {
    expect(rateFor('claude-retired-1')).toBeNull()
    expect(priceUsage('claude-retired-1', usage({ inputTokens: MILLION }))).toEqual({
      kind: 'unpriced',
      model: 'claude-retired-1',
    })
  })

  it('reports unpriced even for a call with no tokens, where a zero would look right', () => {
    expect(priceUsage('claude-retired-1', NO_USAGE)).toEqual({ kind: 'unpriced', model: 'claude-retired-1' })
  })

  it('makes a session that touched one unpriced model unmeasured, not partly priced', () => {
    const spend: Spend = spendOf(
      [
        { model: OPUS_5_5, usage: usage({ cacheReadTokens: MILLION }) },
        { model: 'claude-retired-1', usage: usage({ inputTokens: 10 }) },
      ],
      AT,
    )
    expect(spend).toEqual({ kind: 'unmeasured', why: 'unpriced model claude-retired-1' })
  })
})

describe('a session priced into the run log spend', () => {
  it('keeps each model at its own rate in a session that ran on both, and keeps the tokens', () => {
    const opus5 = usage({ cacheReadTokens: MILLION })
    const opus55 = usage({ cacheReadTokens: MILLION, cacheWrite1hTokens: MILLION })
    const spend = spendOf(
      [
        { model: OPUS, usage: opus5 },
        { model: OPUS_5_5, usage: opus55 },
      ],
      AT,
    )
    expect(spend.kind).toBe('measured')
    if (spend.kind !== 'measured' || spend.from !== 'transcript') throw new Error('expected a transcript spend')
    expect(spend.dollars).toBeCloseTo(0.5 + 0.2 + 8, 10)
    expect(spend.at).toBe(AT)
    expect(spend.tokens).toEqual(plusUsage(opus5, opus55))
  })

  it('reads a session with no calls as unmeasured, not as zero dollars', () => {
    expect(spendOf([], AT)).toEqual({ kind: 'unmeasured', why: 'no priced calls in the session' })
  })
})
