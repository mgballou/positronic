/**
 * What a Claude session's tokens cost, ported from assistant-core's
 * `packages/harness/src/pricing.ts` in the legacy engine.
 *
 * **Cache tokens are not input tokens.** A long agent session is almost all
 * cache reads, priced at a tenth of input, and cache writes, priced at 1.25×
 * (five-minute TTL) or 2× (one-hour TTL). Pricing cache reads as input
 * overstates a real session several times over. So input and output are the
 * published per-million rates, and the cache columns are the documented
 * multiples of input rather than four numbers per model that can drift apart.
 *
 * **Except where the provider broke the read multiple.** Opus 5.5 and 5.6 read
 * cache at $0.20 against $4 input, and Sonnet 5.5 and 5.6 at $0.10 against $2: a
 * twentieth and not a tenth, while their writes still sit at 1.25× and 2×. A row with only input and output would
 * price every one of its cache reads at double, and cache reads are most of a
 * week's spend. So a row may state `cacheRead` outright, and a row that does
 * not keeps the multiple, to the bit.
 *
 * **An unpriced model is reported, never counted as free.** A model the table
 * does not list makes the whole session's spend `unmeasured`, naming the model,
 * because a silent zero would read as "spent nothing" (see `Spend` in
 * `packages/deciding/src/calibrate.ts`).
 */

import type { Dollars, Instant, Spend, TokenSums } from '../../../packages/deciding/src/index.js'
import { dollars } from '../../../packages/deciding/src/index.js'

export type ModelRate = {
  /** Dollars per million input tokens. */
  readonly input: number
  /** Dollars per million output tokens. */
  readonly output: number
  /**
   * Dollars per million cache-read tokens, set only where the published rate is
   * not `CACHE_READ_MULTIPLE` of input. Absent, the multiple applies.
   */
  readonly cacheRead?: number
}

export const PRICES: Readonly<Record<string, ModelRate>> = {
  'claude-fable-5': { input: 10.0, output: 50.0 },
  'claude-mythos-5': { input: 10.0, output: 50.0 },
  'claude-opus-5-5': { input: 4.0, output: 20.0, cacheRead: 0.2 },
  'claude-opus-5-6': { input: 4.0, output: 20.0, cacheRead: 0.2 },
  'claude-opus-5': { input: 5.0, output: 25.0 },
  'claude-opus-4-8': { input: 5.0, output: 25.0 },
  'claude-opus-4-7': { input: 5.0, output: 25.0 },
  'claude-opus-4-6': { input: 5.0, output: 25.0 },
  'claude-sonnet-5': { input: 2.0, output: 10.0 },
  'claude-sonnet-5-5': { input: 2.0, output: 10.0, cacheRead: 0.1 },
  'claude-sonnet-5-6': { input: 2.0, output: 10.0, cacheRead: 0.1 },
  'claude-sonnet-4-6': { input: 3.0, output: 15.0 },
  'claude-haiku-4-5': { input: 1.0, output: 5.0 },
}

export const CACHE_READ_MULTIPLE = 0.1
export const CACHE_WRITE_5M_MULTIPLE = 1.25
export const CACHE_WRITE_1H_MULTIPLE = 2.0

/** A model id may carry a date suffix the table does not list. */
const DATED = /-\d{8}$/

/** `null` when the model is not in the table, which is a finding rather than a zero. */
export function rateFor(model: string): ModelRate | null {
  const exact = PRICES[model]
  if (exact !== undefined) return exact
  return PRICES[model.replace(DATED, '')] ?? null
}

export const NO_USAGE: TokenSums = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWrite5mTokens: 0,
  cacheWrite1hTokens: 0,
}

export const plusUsage = (a: TokenSums, b: TokenSums): TokenSums => ({
  inputTokens: a.inputTokens + b.inputTokens,
  outputTokens: a.outputTokens + b.outputTokens,
  cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
  cacheWrite5mTokens: a.cacheWrite5mTokens + b.cacheWrite5mTokens,
  cacheWrite1hTokens: a.cacheWrite1hTokens + b.cacheWrite1hTokens,
})

/** What one model's tokens cost. `unpriced` carries the id so the reason can name it. */
export type Priced =
  | { readonly kind: 'priced'; readonly dollars: Dollars }
  | { readonly kind: 'unpriced'; readonly model: string }

export function priceUsage(model: string, usage: TokenSums): Priced {
  const rate = rateFor(model)
  if (rate === null) return { kind: 'unpriced', model }

  /** Kept as the same product, in the same order, so an unchanged row prices identically. */
  const cacheRead =
    rate.cacheRead === undefined
      ? usage.cacheReadTokens * rate.input * CACHE_READ_MULTIPLE
      : usage.cacheReadTokens * rate.cacheRead

  const perMillion =
    usage.inputTokens * rate.input +
    cacheRead +
    usage.cacheWrite5mTokens * rate.input * CACHE_WRITE_5M_MULTIPLE +
    usage.cacheWrite1hTokens * rate.input * CACHE_WRITE_1H_MULTIPLE +
    usage.outputTokens * rate.output

  return { kind: 'priced', dollars: dollars(perMillion / 1_000_000) }
}

/** One model's share of a session: the tokens its calls used, already deduplicated by call. */
export type ModelUsage = { readonly model: string; readonly usage: TokenSums }

/**
 * A session's spend, each model at its own rate, as the `Spend` a
 * `cost.measured` event carries. One unpriced model makes the whole figure
 * `unmeasured` rather than partly right, and a session with no calls is
 * `unmeasured` rather than zero dollars.
 */
export function spendOf(session: readonly ModelUsage[], at: Instant): Spend {
  if (session.length === 0) return { kind: 'unmeasured', why: 'no priced calls in the session' }

  let total = 0
  let tokens = NO_USAGE
  const unpriced: string[] = []
  for (const { model, usage } of session) {
    const priced = priceUsage(model, usage)
    if (priced.kind === 'unpriced') {
      if (!unpriced.includes(model)) unpriced.push(model)
      continue
    }
    total += priced.dollars
    tokens = plusUsage(tokens, usage)
  }

  if (unpriced.length > 0) return { kind: 'unmeasured', why: `unpriced model ${unpriced.join(', ')}` }
  return { kind: 'measured', dollars: dollars(total), from: 'transcript', at, tokens }
}
