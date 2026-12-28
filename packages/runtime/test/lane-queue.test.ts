import type { LaneQueue, QueueRow } from '@positronic/records'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { describe, expect, it } from 'vitest'

import { RecordRefused, laneQueueRepository, laneQueueViolations, laneRowRefusals } from '../src/index.js'
import { useRoot } from './helpers.js'
import { sharedCodexSolLanes } from '../../../test/fixtures/provider-pool.js'

const box = useRoot()
const night = { name: 'night', on: true, selfWorkCapPct: 10 }
const queues = laneQueueRepository([night])
const at = (): string => join(box.root, 'lane-queue.json')

const row = (id: string, project: string, extra: Partial<QueueRow> = {}): QueueRow => ({
  id,
  budget: 1,
  minutes: 15,
  lock: null,
  project,
  lane: 'night',
  brief: `briefs/${id}.md`,
  ...extra,
})

const queue = (rows: QueueRow[]): LaneQueue => ({ rows })

describe('lane queue writes', () => {
  it('refuses two independent rows of a capped model family when written', async () => {
    const cappedQueues = laneQueueRepository([{ ...night, familyCaps: { sol: 1 } }])
    const rows = [
      row('row-a', 'alpha', { agent: { model: 'sol@6.1' } }),
      row('row-b', 'beta', { agent: { model: 'sol@6.1' } }),
    ]

    expect(laneQueueViolations(rows, [{ ...night, familyCaps: { sol: 1 } }])).toEqual([
      'night: model family sol may run at least 2 rows at once; cap is 1',
    ])
    await expect(cappedQueues.write(at(), queue(rows))).rejects.toThrow(/family sol/)
  })

  it('allows capped family rows that share a lock or are ordered by after', () => {
    const limits = [{ ...night, familyCaps: { sol: 1 } }]
    const sameLock = [
      row('row-a', 'alpha', { agent: { model: 'sol@6.1' }, lock: 'shared' }),
      row('row-b', 'beta', { agent: { model: 'sol@6.1' }, lock: 'shared' }),
    ]
    const chained = [
      row('row-a', 'alpha', { agent: { model: 'sol@6.1' } }),
      row('row-b', 'beta', {
        agent: { model: 'sol@6.1' },
        preconditions: [{ kind: 'after', tasks: ['row-a'] }],
      }),
    ]

    expect(laneQueueViolations(sameLock, limits)).toEqual([])
    expect(laneQueueViolations(chained, limits)).toEqual([])
  })

  it('allows two simultaneous rows at cap 2 and leaves uncapped families unrestricted', () => {
    const rows = [
      row('row-a', 'alpha', { agent: { model: 'sol@6.1' } }),
      row('row-b', 'beta', { agent: { model: 'sol' } }),
      row('row-c', 'gamma', { agent: { model: 'astra@6.1' } }),
    ]

    expect(laneQueueViolations(rows, [{ ...night, familyCaps: { sol: 2 } }])).toEqual([])
    expect(laneQueueViolations(rows, [night])).toEqual([])
  })
})

describe('family resolution', () => {
  it('does not resolve model families when a lane has no family rules', () => {
    const rows = [row('row-a', 'alpha', { agent: { model: 'claude-opus-5-5' } })]

    expect(laneQueueViolations(rows, [night])).toEqual([])
  })

  it('resolves full model IDs through the lane declarations before applying family caps', () => {
    const lane = {
      ...night,
      familyCaps: { sol: 1, luna: 1, opus: 1, sonnet: 1, haiku: 1 },
      modelFamilies: [
        { family: 'sol', models: [{ id: 'gpt-6.1-sol' }] },
        { family: 'luna', models: [{ id: 'gpt-6-luna' }] },
        { family: 'opus', models: [{ id: 'claude-opus-5-5' }] },
        { family: 'sonnet', models: [{ id: 'claude-sonnet-5-5' }] },
        { family: 'haiku', models: [{ id: 'claude-haiku-5-5' }] },
      ],
    }
    const rows = [
      row('row-a', 'alpha', { agent: { model: 'claude-opus-5-5' } }),
      row('row-b', 'beta', { agent: { model: 'gpt-6-luna' } }),
      row('row-c', 'gamma', { agent: { model: 'gpt-6.1-sol' } }),
      row('row-d', 'delta', { agent: { model: 'gpt-6.1-sol' } }),
      row('row-e', 'epsilon', { agent: { model: 'claude-sonnet-5-5' } }),
      row('row-f', 'zeta', { agent: { model: 'claude-haiku-5-5' } }),
    ]

    expect(laneQueueViolations(rows, [lane])).toEqual([
      'night: model family sol may run at least 2 rows at once; cap is 1',
    ])
  })
})

describe('pool family caps', () => {
  it('counts family caps across lanes that share one pool', () => {
    const lanes = [...sharedCodexSolLanes]
    const rows = [
      row('row-a', 'alpha', { lane: 'night', agent: { model: 'sol@6.1' } }),
      row('row-b', 'beta', { lane: 'noon', agent: { model: 'sol@6.1' } }),
    ]

    expect(laneQueueViolations(rows, lanes)).toEqual([
      'codex: model family sol may run at least 2 rows at once; cap is 1',
    ])
  })

  it('includes intermediate non-family rows when checking after dependencies', () => {
    const lane = {
      ...night,
      familyCaps: { sol: 1 },
      modelFamilies: [{ family: 'luna', models: [{ id: 'gpt-6-luna' }] }],
    }
    const rows = [
      row('row-a', 'alpha', { agent: { model: 'sol@6.1' } }),
      row('row-b', 'beta', {
        agent: { model: 'gpt-6-luna' },
        preconditions: [{ kind: 'after', tasks: ['row-a'] }],
      }),
      row('row-c', 'gamma', {
        agent: { model: 'sol@6.1' },
        preconditions: [{ kind: 'after', tasks: ['row-b'] }],
      }),
    ]

    expect(laneQueueViolations(rows, [lane])).toEqual([])
  })

  it('stops at cap plus one for a 30-row hard case under 100ms', () => {
    const chains = Array.from({ length: 6 }, (_, chainIndex) => {
      const chain = String.fromCharCode(97 + chainIndex)
      return Array.from({ length: 5 }, (_, step) => row(`chain-${chain}-${step + 1}`, `project-${chain}`, {
        agent: { model: 'sol@6.1' },
        ...(step === 0 ? {} : {
          preconditions: [{ kind: 'after' as const, tasks: [`chain-${chain}-${step}`] }],
        }),
      }))
    }).flat()
    const start = performance.now()
    const violations = laneQueueViolations(chains, [{ ...night, familyCaps: { sol: 5 } }])
    const elapsed = performance.now() - start

    expect(violations).toEqual([
      'night: model family sol may run at least 6 rows at once; cap is 5',
    ])
    expect(elapsed).toBeLessThan(100)
  })

  it('defaults configured expensive families to one and reports full model IDs as unresolved', () => {
    const rows = [
      row('row-a', 'alpha', { agent: { model: 'sol@6.1' } }),
      row('row-b', 'beta', { agent: { model: 'sol' } }),
      row('row-c', 'gamma', { agent: { model: 'gpt-6.1-sol' } }),
    ]

    expect(laneQueueViolations(rows, [{ ...night, expensiveFamilies: ['sol'] }])).toEqual([
      'row-c: unresolved model family for gpt-6.1-sol',
      'night: model family sol may run at least 2 rows at once; cap is 1',
    ])
  })
})

describe('queue lane rules', () => {
  it('accepts an empty queue without lane violations', () => {
    expect(laneQueueViolations([], [night])).toEqual([])
  })

  it('reports rows that name an unknown lane', () => {
    expect(laneQueueViolations([row('row-a', 'alpha', { lane: 'morning' })], [night])).toEqual([
      'row-a: unknown lane morning',
    ])
  })

  it('refuses rows with no lane when the queue declares lanes', async () => {
    const rows = Array.from({ length: 10 }, (_, i) =>
      row(`row-${i + 1}`, 'alpha', { lane: undefined, selfWork: true }),
    )

    await expect(queues.write(at(), queue(rows))).rejects.toThrow(/no lane/)
  })

  it('reports duplicate lane names', () => {
    const duplicate = [
      { name: 'night', on: true }, { name: 'night', on: false },
    ]

    expect(laneQueueViolations([], duplicate)).toEqual(['duplicate lane: night'])
  })
})

describe('lane queue writes', () => {
  it('refuses a project over its row share before touching the file', async () => {
    const path = at()
    const constrainedQueues = laneQueueRepository([{ ...night, shares: { alpha: 50 } }])
    const allowed = queue([row('row-a', 'alpha'), row('row-b', 'beta')])
    await constrainedQueues.write(path, allowed)

    const breaking = queue([row('row-a', 'alpha')])
    await expect(constrainedQueues.write(path, breaking)).rejects.toBeInstanceOf(RecordRefused)
    expect(await readFile(path, 'utf8')).toBe(`${JSON.stringify(allowed, null, 2)}\n`)
  })

  it('checks rows against lane shares supplied separately from the queue record', async () => {
    const path = at()
    const constrainedQueues = laneQueueRepository([{ ...night, shares: { alpha: 50 } }])
    await constrainedQueues.write(path, queue([row('row-a', 'alpha'), row('row-b', 'beta')]))

    await expect(constrainedQueues.write(path, queue([row('row-a', 'alpha')]))).rejects.toThrow(/row share/)
  })

  it('refuses a project outside the lane only list', async () => {
    const constrainedQueues = laneQueueRepository([{ ...night, only: ['alpha'] }])
    const breaking = queue([row('row-a', 'beta')])

    await expect(constrainedQueues.create(at(), breaking)).rejects.toThrow(/only list/)
  })

  it('refuses two of two self-work rows in a capped midnight lane', async () => {
    const rows = Array.from({ length: 2 }, (_, i) =>
      row(`row-${i + 1}`, 'alpha', { lane: 'midnight', selfWork: true }),
    )
    const midnightQueues = laneQueueRepository([
      { name: 'midnight', on: true, selfWorkCapPct: 10 },
    ])

    await expect(midnightQueues.write(at(), queue(rows))).rejects.toThrow(/10% row cap/)
  })

  it('writes self-work rows in a noon lane with no cap', async () => {
    const rows = Array.from({ length: 2 }, (_, i) =>
      row(`row-${i + 1}`, 'alpha', { lane: 'noon', selfWork: true }),
    )

    const noonQueues = laneQueueRepository([{ name: 'noon', on: true }])
    await expect(noonQueues.write(at(), queue(rows))).resolves.toBeUndefined()
  })

  it('writes self-work rows in a night lane with no cap', async () => {
    const rows = Array.from({ length: 2 }, (_, i) =>
      row(`row-${i + 1}`, 'alpha', { selfWork: true }),
    )
    const uncappedNightQueues = laneQueueRepository([{ name: 'night', on: true }])

    await expect(uncappedNightQueues.write(at(), queue(rows))).resolves.toBeUndefined()
  })

  it('refuses a share violation when creating a queue', async () => {
    const constrainedQueues = laneQueueRepository([{ ...night, shares: { alpha: 0 } }])
    const breaking = queue([row('row-a', 'alpha')])

    await expect(constrainedQueues.create(at(), breaking)).rejects.toThrow(/row share/)
  })

  it('writes a compliant queue whose lane has no pool', async () => {
    const path = at()
    const allowed = queue([
      row('row-a', 'alpha', { selfWork: true }),
      ...Array.from({ length: 9 }, (_, i) => row(`row-${i + 1}`, 'beta')),
    ])
    const compliantQueues = laneQueueRepository([
      { ...night, shares: { alpha: 10 }, only: ['alpha', 'beta'] },
    ])

    await expect(compliantQueues.write(path, allowed)).resolves.toBeUndefined()
    expect(await compliantQueues.read(path)).toEqual(allowed)
  })

  it('reports each broken lane rule from the queue validator', () => {
    const invalid = [row('row-a', 'beta', { selfWork: true })]
    const limits = [{ ...night, shares: { alpha: 0 }, only: ['alpha'] }]

    expect(laneQueueViolations(invalid, limits)).toEqual([
      "row-a: project is outside lane night's only list",
      'night: self-work exceeds the 10% row cap',
    ])
  })
})

it('counts no review or fix row toward a share when it checks a queue', () => {
  const lanes = [{ ...night, shares: { site: 50 } }]
  const rows = [row('review-row', 'site', { prFollowUp: true }), row('docs-row', 'docs'), row('site-row', 'site')]
  expect(laneQueueViolations(rows, lanes)).toEqual([])
})

it('checks existing queue files against the current lane rules on read', async () => {
  const restricted = laneQueueRepository([{ ...night, only: ['site'] }])
  expect(await restricted.read(at())).toBeNull()
  await queues.write(at(), queue([row('outside', 'other')]))
  await expect(restricted.read(at())).rejects.toThrow(/outside: project is outside/)
})

it('uses instance shares and a default cap while respecting explicit overrides', async () => {
  const lane = { name: 'night', at: '23:00', on: true, share: { site: 50 } }
  const work = queue([row('one', 'site', { selfWork: true }), row('two', 'docs')])
  await expect(laneQueueRepository([lane]).write(at(), work)).rejects.toThrow(/10% row cap/)
  const raised = laneQueueRepository([{ ...lane, selfWorkCapPct: 50 }])
  await raised.write(at(), work)
  await expect(raised.read(at())).resolves.toEqual(work)
  await expect(raised.write(at(), queue([row('one', 'site')]))).rejects.toThrow(/50% row share/)
})

describe('choosing which rows a lane admits', () => {
  const rules = { name: 'night', at: '23:00', on: true, share: { site: 50 }, selfWorkCapPct: 50 }

  it('admits two held rows that fit only together', () => {
    const rows = [row('alpha-row', 'site', { selfWork: true }), row('beta-row', 'docs', { selfWork: true }), row('gamma-row', 'site')]
    expect([...laneRowRefusals(rows, rules)]).toEqual([['alpha-row', 'project site exceeds its 50% row share']])
  })

  it('recalculates the share after holding a row', () => {
    const rows = [row('alpha-row', 'site'), row('beta-row', 'site'), row('gamma-row', 'site'), row('delta-row', 'docs')]
    expect([...laneRowRefusals(rows, rules).keys()]).toEqual(['beta-row', 'gamma-row'])
  })

  it('admits an unrelated row while an earlier admission is over its limit', () => {
    expect([...laneRowRefusals([row('beta-row', 'docs')], rules, [row('alpha-row', 'site', { selfWork: true })])]).toEqual([])
  })

  it('holds a self-work fix to the cap, which counts it with every other row', () => {
    const history = [row('code-row', 'site', { selfWork: true }), row('docs-row', 'docs', { selfWork: false })]
    const fix = row('fix-row', 'site', { prFollowUp: true, selfWork: true })
    const third = { name: 'night', at: '23:00', on: true, selfWorkCapPct: 34 }
    expect(laneRowRefusals([fix], third, history).get('fix-row')).toBe('self-work exceeds the 34% row cap')
    // A review filed beside it is a row of the run like any other, so it makes room.
    expect(laneRowRefusals([fix, row('review-row', 'site', { prFollowUp: true })], { ...third, selfWorkCapPct: 50 }, history).size).toBe(0)
  })

  it('only offers self-work space guaranteed by older admissions', () => {
    const candidate = row('next-row', 'docs', { selfWork: true })
    const past = row('past-row', 'docs')
    expect(laneRowRefusals([candidate], rules, [past]).get(candidate.id)).toContain('cannot verify')
    expect(laneRowRefusals([candidate], rules, [{ ...past, selfWork: false }]).size).toBe(0)
  })

  it('admits as many rows as any valid selection, keeps the earliest such rows and settles in one pass', () => {
    const kinds = [['site', false], ['site', true], ['docs', false], ['docs', true], ['other', true]] as const
    const lanes = [rules, { ...rules, share: { site: 50, docs: 25 } }, { ...rules, share: { site: 0, docs: 60 }, selfWorkCapPct: 34 }]
    const histories = [[], [row('past-row', 'site', { selfWork: true })], [row('past-row', 'docs', { selfWork: false }), row('older-row', 'other', { selfWork: false })]]
    for (const lane of lanes) for (const admitted of histories) for (let code = 0; code < kinds.length ** 5; code += 1) {
      const rows = Array.from({ length: 5 }, (_, at) => {
        const [project, selfWork] = kinds[Math.floor(code / kinds.length ** at) % kinds.length]!
        return row(`row-${at}`, project, { selfWork })
      })
      const limits = [
        ...Object.entries(lane.share).map(([project, pct]) => ({ pct, matches: (one: QueueRow) => one.project === project })),
        { pct: lane.selfWorkCapPct, matches: (one: QueueRow) => one.selfWork === true },
      ]
      // Bit 4 is the first row, so among equal sizes the larger mask keeps the earlier rows.
      let best: QueueRow[] = []
      for (let mask = 31; mask > 0; mask -= 1) {
        const chosen = rows.filter((_, at) => (mask >> (4 - at)) & 1)
        const all = [...admitted, ...chosen]
        const fits = limits.every(({ pct, matches }) =>
          !chosen.some(matches) || all.filter(matches).length * 100 <= pct * all.length)
        if (fits && chosen.length > best.length) best = chosen
      }
      const held = laneRowRefusals(rows, lane, admitted)
      const kept = rows.filter(one => !held.has(one.id))
      if (kept.map(one => one.id).join() !== best.map(one => one.id).join()) {
        expect({ lane, admitted, rows, kept }).toEqual({ lane, admitted, rows, kept: best })
      }
      const again = laneRowRefusals(rows.filter(one => held.has(one.id)), lane, [...admitted, ...kept])
      if (again.size !== held.size) expect([...again.keys()]).toEqual([...held.keys()])
    }
  })
})

describe('choosing among the review and fix rows of a PR', () => {
  const rules = { name: 'night', at: '23:00', on: true, share: { site: 50 }, selfWorkCapPct: 50 }

  it('leaves them out of every project share', () => {
    const history = [row('code-row', 'site', { selfWork: false }), row('docs-row', 'docs', { selfWork: false })]
    const review = row('review-row', 'site', { prFollowUp: true, selfWork: false })
    expect(laneRowRefusals([review], rules, history).size).toBe(0)
    // Admitted, it takes none of the share and makes no room in it.
    expect(laneRowRefusals([row('site-row', 'site')], rules, [...history, review]).get('site-row')).toContain('50% row share')
    const spare = [...history, row('more-docs', 'docs', { selfWork: false })]
    expect(laneRowRefusals([row('site-row', 'site')], rules, [...spare, review]).size).toBe(0)
  })

  it('weighs a self-work fix against the queued rows it competes with', () => {
    const lane = { ...rules, share: { site: 34 } }
    const past = row('past-fix', 'site', { selfWork: true, prFollowUp: true })
    const rows = [
      row('q0', 'site', { selfWork: true }), row('q1', 'site'), row('fix-row', 'docs', { selfWork: true, prFollowUp: true }),
      row('q3', 'docs'), row('q4', 'docs'),
    ]
    expect([...laneRowRefusals(rows, lane, [past])]).toEqual([['q0', 'project site exceeds its 34% row share']])
  })

  it('admits as many rows as any valid selection when follow-ups are among them', () => {
    const kinds = [['site', false, false], ['site', true, false], ['docs', false, false], ['docs', true, false], ['site', true, true], ['docs', false, true]] as const
    const lanes = [rules, { ...rules, share: { site: 34 } }]
    const histories = [[], [row('past-fix', 'site', { selfWork: true, prFollowUp: true })]]
    for (const lane of lanes) for (const admitted of histories) for (let code = 0; code < kinds.length ** 5; code += 1) {
      const rows = Array.from({ length: 5 }, (_, at) => {
        const [project, selfWork, prFollowUp] = kinds[Math.floor(code / kinds.length ** at) % kinds.length]!
        return row(`row-${at}`, project, { selfWork, prFollowUp })
      })
      const fits = (chosen: readonly QueueRow[]): boolean => {
        const all = [...admitted, ...chosen]
        const shared = all.filter(one => !one.prFollowUp)
        const site = (one: QueueRow) => one.project === 'site' && !one.prFollowUp
        const self = (one: QueueRow) => one.selfWork === true
        return (!chosen.some(site) || shared.filter(site).length * 100 <= lane.share.site * shared.length) &&
          (!chosen.some(self) || all.filter(self).length * 100 <= lane.selfWorkCapPct * all.length)
      }
      let most = 0
      for (let mask = 31; mask > 0; mask -= 1) {
        const chosen = rows.filter((_, at) => (mask >> at) & 1)
        if (chosen.length > most && fits(chosen)) most = chosen.length
      }
      const held = laneRowRefusals(rows, lane, admitted)
      const kept = rows.filter(one => !held.has(one.id))
      if (kept.length !== most || !fits(kept)) expect({ lane, admitted, rows, kept }).toEqual({ most })
    }
  })
})
