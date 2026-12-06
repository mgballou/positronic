import { describe, expect, it } from 'vitest'

import type { AgentLifecycle, AgentRecord, TerminalId } from '../src/agent.js'
import { decodeTerminalId, resolveAgent, terminalId } from '../src/agent.js'
import { agentName } from '../src/primitives.js'

const ATLAS = agentName('the-assistant')
const OTHER = agentName('someone-else')

const term = (isoMillis: number): TerminalId =>
  terminalId(`term_${(isoMillis * 1000).toString(16)}`)

const ASSET_BRIDGE = term(1_787_497_921_000)
const GAUNTLET = term(1_787_460_371_000)
const MERGE = term(1_787_461_278_000)

const agent = (state: AgentLifecycle, terminalId: TerminalId, name = ATLAS): AgentRecord => ({
  name,
  terminalId,
  state,
})

describe('decoding a terminal id', () => {
  it('reads microseconds since epoch as the pane creation time', () => {
    expect(decodeTerminalId(ASSET_BRIDGE)).toBe(1_787_497_921_000)
  })

  it('is thirteen hex digits for a time in 2026', () => {
    expect(ASSET_BRIDGE).toHaveLength(18)
  })

  it('reads a second known start', () => {
    expect(decodeTerminalId(GAUNTLET)).toBe(1_787_460_371_000)
  })

  it('refuses something that is not a terminal id', () => {
    expect(decodeTerminalId(terminalId('wA:p1'))).toBeNull()
  })

  it('refuses an id too long to be a time', () => {
    expect(decodeTerminalId(terminalId('term_ffffffffffffffffff'))).toBeNull()
  })
})

describe('when nothing carries the name', () => {
  it('is not found among no agents', () => {
    expect(resolveAgent(ATLAS, [])).toEqual({ kind: 'not-found' })
  })

  it('is not found among agents with other names', () => {
    expect(resolveAgent(ATLAS, [agent('idle', ASSET_BRIDGE, OTHER)])).toEqual({
      kind: 'not-found',
    })
  })
})

describe('a blocked agent ranks last, and last is not absent', () => {
  /**
   * It answered `not-found` here, and that made a live pane invisible to every
   * caller that wanted to look at one rather than prompt it — `#observeTask`
   * and `#retire` both ask this question first. Three panes on 2 September.
   */
  it('resolves the blocked one when nothing else carries the name', () => {
    const r = resolveAgent(ATLAS, [agent('blocked', ASSET_BRIDGE)])
    expect(r.kind === 'one' ? r.ref.terminalId : null).toBe(ASSET_BRIDGE)
  })

  it('still finds nothing when no agent carries the name at all', () => {
    expect(resolveAgent(ATLAS, [agent('blocked', ASSET_BRIDGE, OTHER)])).toEqual({
      kind: 'not-found',
    })
  })

  it('does not count as an ambiguity beside a live one', () => {
    const r = resolveAgent(ATLAS, [agent('blocked', ASSET_BRIDGE), agent('idle', GAUNTLET)])
    expect(r.kind).toBe('one')
  })

  it('loses to a live pane however new it is', () => {
    const r = resolveAgent(ATLAS, [agent('blocked', ASSET_BRIDGE), agent('done', GAUNTLET)])
    expect(r.kind === 'one' ? r.ref.terminalId : null).toBe(GAUNTLET)
  })

  it('takes the newest when every pane carrying the name is blocked', () => {
    const r = resolveAgent(ATLAS, [agent('blocked', GAUNTLET), agent('blocked', ASSET_BRIDGE)])
    expect(r.kind === 'ambiguous' ? r.ref.terminalId : null).toBe(ASSET_BRIDGE)
  })
})

describe('one agent', () => {
  it('resolves to it', () => {
    const r = resolveAgent(ATLAS, [agent('idle', ASSET_BRIDGE)])
    expect(r.kind === 'one' ? r.ref.terminalId : null).toBe(ASSET_BRIDGE)
  })

  it('carries when the pane was born', () => {
    const r = resolveAgent(ATLAS, [agent('idle', ASSET_BRIDGE)])
    expect(r.kind === 'one' ? r.ref.createdAt : null).toBe(1_787_497_921_000)
  })

  it('resolves a working agent', () => {
    expect(resolveAgent(ATLAS, [agent('working', ASSET_BRIDGE)]).kind).toBe('one')
  })

  it('resolves a done agent', () => {
    expect(resolveAgent(ATLAS, [agent('done', ASSET_BRIDGE)]).kind).toBe('one')
  })
})

describe('the tiers', () => {
  it('prefers idle over working', () => {
    const r = resolveAgent(ATLAS, [agent('working', ASSET_BRIDGE), agent('idle', GAUNTLET)])
    expect(r.kind === 'ambiguous' ? r.ref.terminalId : null).toBe(GAUNTLET)
  })

  it('prefers working over done', () => {
    const r = resolveAgent(ATLAS, [agent('done', ASSET_BRIDGE), agent('working', GAUNTLET)])
    expect(r.kind === 'ambiguous' ? r.ref.terminalId : null).toBe(GAUNTLET)
  })

  it('prefers an older idle pane over a newer working one', () => {
    const r = resolveAgent(ATLAS, [agent('working', ASSET_BRIDGE), agent('idle', MERGE)])
    expect(r.kind === 'ambiguous' ? r.ref.terminalId : null).toBe(MERGE)
  })
})

describe('within a tier, the newest wins', () => {
  it('takes the newer of two idle panes', () => {
    const r = resolveAgent(ATLAS, [agent('idle', GAUNTLET), agent('idle', ASSET_BRIDGE)])
    expect(r.kind === 'ambiguous' ? r.ref.terminalId : null).toBe(ASSET_BRIDGE)
  })

  it('is not swayed by the order it was given them in', () => {
    const r = resolveAgent(ATLAS, [agent('idle', ASSET_BRIDGE), agent('idle', GAUNTLET)])
    expect(r.kind === 'ambiguous' ? r.ref.terminalId : null).toBe(ASSET_BRIDGE)
  })

  it('ranks a pane with an unreadable id last', () => {
    const r = resolveAgent(ATLAS, [agent('idle', terminalId('wA:p1')), agent('idle', GAUNTLET)])
    expect(r.kind === 'ambiguous' ? r.ref.terminalId : null).toBe(GAUNTLET)
  })
})

describe('duplicates are surfaced, never a reason to drop a night', () => {
  it('still resolves when two answer to the name', () => {
    const r = resolveAgent(ATLAS, [agent('idle', GAUNTLET), agent('idle', ASSET_BRIDGE)])
    expect(r.kind).toBe('ambiguous')
  })

  it('carries the losers with it', () => {
    const r = resolveAgent(ATLAS, [agent('idle', GAUNTLET), agent('idle', ASSET_BRIDGE)])
    expect(r.kind === 'ambiguous' ? r.alsoNamed.map((a) => a.terminalId) : null).toEqual([
      GAUNTLET,
    ])
  })

  it('carries all of them when three answer', () => {
    const r = resolveAgent(ATLAS, [
      agent('idle', GAUNTLET),
      agent('idle', ASSET_BRIDGE),
      agent('done', MERGE),
    ])
    expect(r.kind === 'ambiguous' ? r.alsoNamed : null).toHaveLength(2)
  })

  it('never fails on a duplicate', () => {
    const r = resolveAgent(ATLAS, [agent('idle', GAUNTLET), agent('idle', ASSET_BRIDGE)])
    expect(r.kind).not.toBe('not-found')
  })
})
