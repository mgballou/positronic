import { describe, expect, it } from 'vitest'

import { placeStart } from '../src/index.js'
import type { Candidate } from '../src/index.js'

const host = (name: string, freeMiB: number, over: Partial<Candidate> = {}): Candidate => ({
  name, local: name === 'here', reading: { kind: 'ok', freeMiB }, agents: 0,
  reserveMiB: 2048, agentNeedMiB: 1024, maxAgents: 3, ...over,
})

describe('placement', () => {
  it('takes the pinned host even when another has more memory', () => {
    expect(placeStart([host('here', 4000), host('second', 12000)], 'here')).toMatchObject({ kind: 'place', host: 'here' })
  })

  it('takes the host with the most memory free after the start', () => {
    // `second` reads more free, but its agents need more, so `here` is left with more.
    const second = host('second', 9000, { agentNeedMiB: 4000 })
    expect(placeStart([host('here', 7000), second])).toMatchObject({ kind: 'place', host: 'here' })
    expect(placeStart([host('here', 5000), host('second', 9000)])).toMatchObject({ kind: 'place', host: 'second' })
  })

  it('prefers the local host on a tie, in either order', () => {
    expect(placeStart([host('second', 6000), host('here', 6000)])).toMatchObject({ host: 'here' })
    expect(placeStart([host('here', 6000), host('second', 6000)])).toMatchObject({ host: 'here' })
  })

  it('makes a pinned row wait rather than move', () => {
    const result = placeStart([host('here', 12000), host('second', 2000)], 'second')
    expect(result).toMatchObject({ kind: 'wait', why: 'pinned to second: not enough free memory' })
  })

  it('waits when the pin names no configured host', () => {
    expect(placeStart([host('here', 12000)], 'gone')).toMatchObject({ kind: 'wait', why: 'pinned to gone, which is not a configured host' })
  })

  it('says why when no host fits', () => {
    const result = placeStart([host('here', 100), host('second', 100)])
    expect(result).toMatchObject({ kind: 'wait', why: 'no host fits (here: not enough free memory; second: not enough free memory)' })
    expect(result.refusals).toHaveLength(2)
  })

  it('passes over an unreachable, unreadable or pressed host', () => {
    for (const [reading, why] of [
      [{ kind: 'unreachable' }, 'unreachable'],
      [{ kind: 'unreadable' }, 'memory reading is unreadable'],
      [{ kind: 'pressure', freeMiB: 99999, level: 'critical' }, 'memory pressure is critical'],
    ] as const) {
      const result = placeStart([host('here', 4000), host('second', 0, { reading })])
      expect(result).toMatchObject({ kind: 'place', host: 'here', refusals: [{ host: 'second', why }] })
    }
  })

  it('passes over a host at maxAgents', () => {
    const full = host('second', 12000, { agents: 3 })
    expect(placeStart([host('here', 4000), full])).toMatchObject({ host: 'here', refusals: [{ host: 'second', why: 'at maxAgents' }] })
    expect(placeStart([full], 'second')).toMatchObject({ kind: 'wait', why: 'pinned to second: at maxAgents' })
  })

  it('gives the row\'s own reason when it cannot run on a host', () => {
    const result = placeStart([host('second', 12000, { ineligible: 'its checkout has no origin remote' })])
    expect(result).toMatchObject({ kind: 'wait', why: 'no host fits (second: its checkout has no origin remote)' })
  })

  it('waits with no hosts to choose from', () => {
    expect(placeStart([])).toMatchObject({ kind: 'wait' })
  })
})

describe('headroom', () => {
  it('fits at exactly the reserve and not one MiB under it', () => {
    expect(placeStart([host('here', 3072)])).toMatchObject({ kind: 'place' })
    expect(placeStart([host('here', 3071)])).toMatchObject({ kind: 'wait' })
  })

  it('changes its answer with reserveMiB', () => {
    expect(placeStart([host('here', 3072, { reserveMiB: 2049 })])).toMatchObject({ kind: 'wait' })
    expect(placeStart([host('here', 3071, { reserveMiB: 2047 })])).toMatchObject({ kind: 'place' })
  })
})
