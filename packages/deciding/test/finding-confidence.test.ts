import { describe, expect, it } from 'vitest'

import { applyFinding, checkFindingReport, isFindingReportEntry, scopeFinding } from '../src/index.js'

describe('scopeFinding', () => {
  it('makes a high-confidence finding with a check a fix carrying that check', () => {
    const finding = {
      claim: 'The parser accepts an invalid value.',
      evidence: ['The schema permits the value.'],
      confidence: 'high' as const,
      check: 'pnpm test -- parser.test.ts',
    }

    expect(scopeFinding(finding)).toEqual({ kind: 'fix', finding, check: finding.check })
  })

  it('reports a high-confidence finding when it has no runnable check', () => {
    expect(
      scopeFinding({
        claim: 'The parser accepts an invalid value.',
        evidence: ['The schema permits the value.'],
        confidence: 'high',
        check: null,
      }),
    ).toEqual({ kind: 'report', reason: 'no-runnable-check' })
  })

  it('reports a low-confidence finding without including a change', () => {
    expect(
      scopeFinding({
        claim: 'This branch may be unreachable.',
        evidence: ['The path was not exercised.'],
        confidence: 'low',
        check: 'pnpm test -- parser.test.ts',
      }),
    ).toEqual({ kind: 'report', reason: 'low-confidence' })
  })

  it('keeps each finding in a batch on its own outcome', () => {
    const checked = {
      claim: 'A checked issue.',
      evidence: ['Direct evidence.'],
      confidence: 'high' as const,
      check: 'pnpm test',
    }
    const uncertain = {
      claim: 'An uncertain issue.',
      evidence: ['Indirect evidence.'],
      confidence: 'low' as const,
      check: 'pnpm test',
    }

    expect(scopeFinding([checked, uncertain])).toEqual([
      { kind: 'fix', finding: checked, check: checked.check },
      { kind: 'report', reason: 'low-confidence' },
    ])
  })
})

describe('applyFinding', () => {
  it('applies a high-confidence fix and runs its check against the changed value', async () => {
    const finding = {
      claim: 'The parser accepts an invalid value.',
      evidence: ['The schema permits the value.'],
      confidence: 'high' as const,
      check: 'parser rejects invalid values',
    }
    const parser = { acceptedValue: 'invalid' }

    const outcome = await applyFinding(
      finding,
      () => {
        parser.acceptedValue = 'valid'
        return parser
      },
      (check, changedParser) => check === 'parser rejects invalid values' && changedParser.acceptedValue === 'valid',
    )

    expect(parser.acceptedValue).toBe('valid')
    expect(outcome).toEqual({ kind: 'fixed', finding, check: finding.check, value: parser })
  })

  it('reports a low-confidence finding without applying or checking a change', async () => {
    const finding = {
      claim: 'This branch may be unreachable.',
      evidence: ['The path was not exercised.'],
      confidence: 'low' as const,
      check: 'parser rejects invalid values',
    }
    const parser = { acceptedValue: 'invalid' }

    const outcome = await applyFinding(
      finding,
      () => {
        parser.acceptedValue = 'valid'
        return parser
      },
      () => parser.acceptedValue === 'valid',
    )

    expect(parser.acceptedValue).toBe('invalid')
    expect(outcome).toEqual({ kind: 'report', reason: 'low-confidence' })
  })
})

describe('checkFindingReport', () => {
  const high = {
    claim: 'The parser accepts an invalid value.',
    evidence: ['The schema permits the value.'],
    confidence: 'high' as const,
    check: 'pnpm test -- parser.test.ts',
    applied: true,
    checkPassed: true as boolean | null,
    checkOutput: '1 passed' as string | null,
  }
  const low = { ...high, claim: 'The cache may race.', confidence: 'low' as const, applied: false, checkPassed: null, checkOutput: null }

  it('passes a high-confidence fix that ran its check and a low-confidence finding left unchanged', () => {
    expect(checkFindingReport([high, low])).toEqual({
      ok: true,
      verdicts: [
        { claim: high.claim, verdict: 'fixed' },
        { claim: low.claim, verdict: 'reported' },
      ],
    })
  })

  it('fails a change made for a low-confidence finding', () => {
    expect(checkFindingReport([{ ...low, applied: true }]).verdicts).toEqual([
      { claim: low.claim, verdict: 'speculative-change' },
    ])
  })

  it('fails a change made for a high-confidence finding with no check to run', () => {
    expect(checkFindingReport([{ ...high, check: null }]).verdicts[0]?.verdict).toBe('speculative-change')
  })

  it('fails a high-confidence finding left unfixed', () => {
    expect(checkFindingReport([{ ...high, applied: false, checkPassed: null, checkOutput: null }]))
      .toMatchObject({ ok: false, verdicts: [{ verdict: 'unfixed' }] })
  })

  it('fails a fix whose check failed or printed nothing', () => {
    expect(checkFindingReport([{ ...high, checkPassed: false }]).verdicts[0]?.verdict).toBe('unchecked-fix')
    expect(checkFindingReport([{ ...high, checkOutput: '  ' }]).verdicts[0]?.verdict).toBe('unchecked-fix')
  })
})

describe('isFindingReportEntry', () => {
  it('refuses an entry that lacks the applied flag', () => {
    expect(isFindingReportEntry({ claim: 'x', evidence: [], confidence: 'high', check: null })).toBe(false)
  })
})
