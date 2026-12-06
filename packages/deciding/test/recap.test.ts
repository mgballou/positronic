import { describe, expect, it } from 'vitest'
import fc from 'fast-check'

import { EMPTY_RUN_STATE } from '../src/event.js'
import type { RunState } from '../src/event.js'
import type { RecapData } from '../src/recap.js'
import {
  NO_FACTS,
  finishedLine,
  isClean,
  missingFrom,
  missingLine,
  openDecisionsIn,
  recapDataFor,
  recapFactsFor,
  validateRecap,
} from '../src/recap.js'
import {
  costPerPoint,
  dollars,
  instant,
  mins,
  paneId,
  percent,
  taskId,
  zone,
} from '../src/primitives.js'
import type { Task } from '../src/queue.js'

const seeded = (): RunState =>
  EMPTY_RUN_STATE({
    zone: zone('America/New_York'),
    rate: costPerPoint(0.39),
    ceiling: percent(85),
    deadline: instant(1_787_486_400_000),
    concurrency: 3,
    idleSpan: mins(20),
    refill: false,
    recapWait: mins(10),
  })

const task = (id: string): Task => ({
  id: taskId(id),
  budget: dollars(14),
  minutes: mins(120),
  lock: null,
  brief: 'queue/briefs/x.md',
})

const decisions = (n: number): readonly { id: number }[] =>
  Array.from({ length: n }, (_, i) => ({ id: i + 1 }))

describe('the count and the list cannot disagree', () => {
  it('counts twelve when twelve are open', () => {
    const state = { ...seeded(), openDecisions: decisions(12) }
    expect(recapDataFor(state).counts.needsHim).toBe(12)
  })

  it('lists the twelve it counted', () => {
    const state = { ...seeded(), openDecisions: decisions(12) }
    expect(recapDataFor(state).waiting).toHaveLength(12)
  })

  it('counts nothing when nothing is open', () => {
    expect(recapDataFor(seeded()).counts.needsHim).toBe(0)
  })

  it('agrees for any number of open decisions', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 200 }), (n) => {
        const state = { ...seeded(), openDecisions: decisions(n) }
        const recap = recapDataFor(state)
        return recap.counts.needsHim === recap.waiting.length
      }),
    )
  })
})

describe('what ran', () => {
  const state = (): RunState => ({
    ...seeded(),
    queue: [task('a'), task('b'), task('c')],
    owed: [taskId('a'), taskId('b')],
    started: [taskId('a'), taskId('b')],
    running: [{ task: task('b'), pane: paneId('wB:p1'), since: instant(0) }],
    sentinels: [{ task: taskId('a'), seenAt: instant(1_787_468_820_000), outcome: 'merged' }],
  })

  it('reports the resolved task', () => {
    expect(recapDataFor(state()).ran).toHaveLength(1)
  })

  it('counts it finished', () => {
    expect(recapDataFor(state()).counts.finished).toBe(1)
  })

  it('counts what is still pending', () => {
    expect(recapDataFor(state()).counts.queued).toBe(1)
  })

  it('reports no spend as unmeasured rather than as zero', () => {
    const report = recapDataFor(state()).ran[0]
    expect(report?.spend.kind).toBe('unmeasured')
  })

  it('reports a measured spend when the log carried one', () => {
    const withSpend: RunState = {
      ...state(),
      spend: [
        {
          task: taskId('a'),
          spend: {
            kind: 'measured',
            dollars: dollars(6.2),
            from: 'transcript',
            at: instant(0),
          },
        },
      ],
    }
    const report = recapDataFor(withSpend).ran[0]
    expect(report?.spend.kind === 'measured' ? report.spend.dollars : null).toBe(6.2)
  })
})

describe('what broke', () => {
  it('reports every fault the run raised', () => {
    const state: RunState = {
      ...seeded(),
      faults: [
        { fault: { kind: 'workspace-locked', path: '.git/index.lock' }, at: instant(1) },
        { fault: { kind: 'credentials-locked', op: 'push' }, at: instant(2) },
      ],
    }
    expect(recapDataFor(state).broke).toHaveLength(2)
  })

  it('names each one', () => {
    const state: RunState = {
      ...seeded(),
      faults: [{ fault: { kind: 'credentials-locked', op: 'push' }, at: instant(2) }],
    }
    expect(recapDataFor(state).broke[0]?.what).toBe('credentials-locked')
  })
})

describe('seeds and carried items come from outside the run', () => {
  it('are empty when the shell supplied none', () => {
    expect(recapDataFor(seeded()).seeds).toEqual([])
  })

  it('are whatever the shell supplied', () => {
    const recap = recapDataFor(seeded(), {
      seeds: [{ what: 'a better visual' }],
      carried: [],
      decisions: [],
    })
    expect(recap.seeds).toEqual([{ what: 'a better visual' }])
  })
})

/**
 * F-48. `state.openDecisions` holds what this run opened and nothing else, so a
 * recap built from the run alone said *"0 needing him"* over four numbers open
 * on the page. The standing list arrives the way seeds and carried do.
 */
describe('the decisions the run never opened still need him', () => {
  it('counts the standing list the agent repo holds', () => {
    const recap = recapDataFor(seeded(), {
      seeds: [],
      carried: [],
      decisions: [{ id: 47 }, { id: 48 }, { id: 49 }, { id: 50 }],
    })
    expect(recap.counts.needsHim).toBe(4)
  })

  it('lists what it counted, so the section cannot say nobody needs him', () => {
    const recap = recapDataFor(seeded(), {
      seeds: [],
      carried: [],
      decisions: [{ id: 47 }, { id: 50 }],
    })
    expect(recap.waiting).toEqual([{ id: 47 }, { id: 50 }])
  })

  it('counts a decision the run opened and the page carries exactly once', () => {
    const recap = recapDataFor(
      { ...seeded(), openDecisions: [{ id: 47 }] },
      { seeds: [], carried: [], decisions: [{ id: 47 }, { id: 50 }] },
    )
    expect(recap.counts.needsHim).toBe(2)
  })

  it('puts them in the order he answers them, lowest first', () => {
    const recap = recapDataFor(
      { ...seeded(), openDecisions: [{ id: 62 }] },
      { seeds: [], carried: [], decisions: [{ id: 7 }, { id: 50 }] },
    )
    expect(recap.waiting.map((d) => d.id)).toEqual([7, 50, 62])
  })

  it('keeps the count and the list agreeing, which is what the validator checks', () => {
    const recap = recapDataFor(seeded(), {
      seeds: [],
      carried: [],
      decisions: [{ id: 1 }, { id: 2 }, { id: 3 }],
    })
    expect(validateRecap(recap)).toEqual([])
  })
})

/**
 * The page is read as entries, not as a heading and the lines under
 * it, because a renamed heading once dropped the count to zero.
 */
describe('openDecisionsIn', () => {
  it('counts a bold numbered entry under any heading or none, and ignores the headings', () => {
    const page = [
      '# Decisions waiting',
      '',
      '**43 \u00b7 a thing**',
      '',
      '## Whatever this section is called now',
      '',
      '**47 \u00b7 another thing**',
      '',
    ].join('\n')
    expect(openDecisionsIn(page)).toEqual([{ id: 43 }, { id: 47 }])
  })

  it('counts a struck number as answered', () => {
    expect(openDecisionsIn('**~~45~~ \u00b7 done** **Answered.**')).toEqual([])
  })

  it('keeps a number struck anywhere closed even when an unstruck copy follows', () => {
    const page = [
      '**~~26~~ \u00b7 the channel \u2014 research it next?** **Answered 21 August.**',
      '',
      '*Original ask below, kept.*',
      '',
      '**26 \u00b7 the channel \u2014 research it next?**',
      '',
      '**27 \u00b7 still open**',
    ].join('\n')
    expect(openDecisionsIn(page)).toEqual([{ id: 27 }])
  })

  it('keeps a number closed when the unstruck copy comes first', () => {
    expect(openDecisionsIn('**26 \u00b7 ask**\n**~~26~~ \u00b7 answered**')).toEqual([])
  })

  it('ignores lines that do not open in bold with a number', () => {
    const page = [
      'There are **7** of them, and 43 is the worst.',
      '- **8 \u00b7 a list item, not an entry**',
      '47 \u00b7 not bold',
      '**Answered.** 48',
      '**123456 \u00b7 too long to be a number on this page**',
    ].join('\n')
    expect(openDecisionsIn(page)).toEqual([])
  })

  it('names each open decision once, lowest number first', () => {
    expect(openDecisionsIn('**50 \u00b7 b**\n**7 \u00b7 a**\n**24 \u00b7 c**\n**7 \u00b7 a, again**')).toEqual([
      { id: 7 },
      { id: 24 },
      { id: 50 },
    ])
  })

  it('reads a page with no entries as none', () => {
    expect(openDecisionsIn('# Decisions waiting\n\nNothing yet.\n')).toEqual([])
    expect(openDecisionsIn('')).toEqual([])
  })

  it('feeds the recap so needsHim counts the open entries and not the struck ones', () => {
    const recap = recapDataFor(seeded(), {
      seeds: [],
      carried: [],
      decisions: openDecisionsIn('**47 \u00b7 open**\n**~~45~~ \u00b7 answered**'),
    })
    expect(recap.counts.needsHim).toBe(1)
    expect(recap.waiting).toEqual([{ id: 47 }])
  })
})

describe('the validator', () => {
  const built = (): RecapData => recapDataFor({ ...seeded(), openDecisions: decisions(12) })

  it('passes a recap the core built', () => {
    expect(validateRecap(built())).toEqual([])
  })

  it('catches a count that disagrees with its list', () => {
    const tampered: RecapData = { ...built(), counts: { ...built().counts, needsHim: 0 } }
    expect(validateRecap(tampered)).toHaveLength(1)
  })

  it('says which field disagreed', () => {
    const tampered: RecapData = { ...built(), counts: { ...built().counts, needsHim: 0 } }
    expect(validateRecap(tampered)[0]?.field).toBe('needsHim')
  })

  it('says what it should have been', () => {
    const tampered: RecapData = { ...built(), counts: { ...built().counts, needsHim: 0 } }
    expect(validateRecap(tampered)[0]?.is).toBe(12)
  })

  it('catches a finished count that disagrees with what ran', () => {
    const tampered: RecapData = { ...built(), counts: { ...built().counts, finished: 9 } }
    expect(validateRecap(tampered)).toHaveLength(1)
  })
})

describe('the recap is a pure projection', () => {
  it('builds the same recap whenever it is asked', () => {
    const state = { ...seeded(), openDecisions: decisions(3) }
    expect(recapDataFor(state)).toEqual(recapDataFor(state))
  })
})

/**
 * Decision 63 — `expectedNames.every(presentNames)`. A recap could say what
 * finished and could not say whether that was all the run claimed.
 */
describe('what the run claimed against what wrote a sentinel', () => {
  const twoOneLanded = (): RunState => ({
    ...seeded(),
    queue: [task('a'), task('b'), task('c')],
    /**
     * F-56 — `expected` is what the run owed, which is the queue it loaded, not
     * what it managed to start. `c` is owed and never ran, and that is the whole
     * difference: it used to be invisible.
     */
    owed: [taskId('a'), taskId('b'), taskId('c')],
    started: [taskId('a'), taskId('b')],
    sentinels: [{ task: taskId('a'), seenAt: instant(1_787_468_820_000), outcome: 'merged' }],
  })

  it('expects what the run owed, which is the queue it loaded', () => {
    expect(recapFactsFor(twoOneLanded()).expected).toEqual([
      taskId('a'),
      taskId('b'),
      taskId('c'),
    ])
  })

  it('names the one that was owed and never ran', () => {
    expect(recapFactsFor(twoOneLanded()).unstarted).toEqual([taskId('c')])
  })

  it('counts a sentinel as present, carrying what the task said', () => {
    expect(recapFactsFor(twoOneLanded()).present).toEqual([
      { task: taskId('a'), outcome: 'merged', next: null },
    ])
  })

  it('is incomplete while one is missing', () => {
    expect(recapFactsFor(twoOneLanded()).complete).toBe(false)
  })

  it('names what is missing', () => {
    // `c` was owed and never started, so it is missing too — that is F-56's
    // whole point. It used to be invisible because `expected` read `started`.
    expect(missingFrom(recapFactsFor(twoOneLanded()))).toEqual([taskId('b'), taskId('c')])
  })

  it('is complete when every owed task wrote one', () => {
    const both: RunState = {
      ...twoOneLanded(),
      // Every owed name, including the third — a run is not complete while a
      // task it owed has never run, which is the case this used to miss.
      owed: [taskId('a'), taskId('b')],
      queue: [task('a'), task('b')],
      sentinels: [
        { task: taskId('a'), seenAt: instant(1), outcome: 'merged' },
        { task: taskId('b'), seenAt: instant(2), outcome: 'merged' },
      ],
    }
    expect(recapFactsFor(both).complete).toBe(true)
  })

  it('is not complete while a task it owed has never run', () => {
    expect(recapFactsFor(twoOneLanded()).complete).toBe(false)
  })

  it('is complete when the run claimed nothing, because nothing is missing', () => {
    expect(recapFactsFor(seeded()).complete).toBe(true)
  })

  it('rides on the recap data rather than beside it', () => {
    expect(recapDataFor(twoOneLanded()).facts.complete).toBe(false)
  })
})

describe('what the run claimed against what wrote a sentinel', () => {
  /**
   * **A sentinel the run never claimed is not a result this run owes.**
   *
   * `expected` and `present` are read off two different fields and there is no
   * rule that one is a subset of the other: a worktree left over from an
   * earlier run can write a sentinel into a lane that never started that task.
   * It must not make the run look incomplete, and it must not be counted as
   * landed either — `finishedLine` divides by what was claimed.
   *
   * The property that used to sit here asserted
   * `complete === missingFrom(facts).length === 0` over generated claims, which
   * is the same predicate spelled twice: `complete` is
   * `expected.every(present.includes)` and `missingFrom` is
   * `expected.filter(not present.includes)`. It could not fail, so it never
   * covered this — the one case where the two lists genuinely disagree.
   */
  const strangerLanded = (): RunState => ({
    ...seeded(),
    queue: [task('a')],
    owed: [taskId('a')],
    started: [taskId('a')],
    sentinels: [
      { task: taskId('a'), seenAt: instant(1), outcome: 'merged' },
      { task: taskId('z'), seenAt: instant(2), outcome: 'merged' },
    ],
  })

  it('is complete when everything claimed landed, whatever else wrote one', () => {
    expect(recapFactsFor(strangerLanded()).complete).toBe(true)
  })

  it('has nothing missing', () => {
    expect(missingFrom(recapFactsFor(strangerLanded()))).toEqual([])
  })

  it('counts against what the run claimed and not against what landed', () => {
    expect(finishedLine(recapFactsFor(strangerLanded()))).toContain(
      '1 of 1 tasks wrote a sentinel.',
    )
  })

  /** And the inverse: other sentinels do not settle the one that is owed. */
  it('is still incomplete when a stranger landed and a claim did not', () => {
    const state: RunState = {
      ...seeded(),
      queue: [task('a'), task('b')],
      owed: [taskId('a'), taskId('b')],
      started: [taskId('a'), taskId('b')],
      sentinels: [{ task: taskId('z'), seenAt: instant(1), outcome: 'merged' }],
    }
    const facts = recapFactsFor(state)

    expect(facts.complete).toBe(false)
    expect(missingFrom(facts)).toEqual([taskId('a'), taskId('b')])
  })
})

/** `present` carries what the task said, so nothing downstream re-opens the file. */
const landed = (id: string, outcome = 'merged', next: string | null = null) => ({
  task: taskId(id),
  outcome,
  next,
})

describe('the finished line', () => {
  const half = {
    expected: [taskId('a'), taskId('b')],
    present: [landed('a')],
    dropped: [],
    unstarted: [],
    complete: false,
  }

  it('says how many of how many wrote a sentinel', () => {
    expect(finishedLine(half)).toContain('1 of 2 tasks wrote a sentinel')
  })

  // An adopted row's `blocked` record ends the task and the run goes on; the recap must not read it as done.
  it('says a task that ended on a blocked record was blocked', () => {
    const blocked = { ...half, present: [{ ...landed('a', 'Waiting on a decision about the GPU'), blocked: true as const }] }
    expect(finishedLine(blocked)).toContain('  - a — blocked, and the run went on without it. Waiting on a decision about the GPU. Next: nothing.')
  })

  it('carries a blocked record from the log to the recap facts', () => {
    const state: RunState = {
      ...seeded(),
      queue: [task('a')],
      owed: [taskId('a')],
      started: [taskId('a')],
      sentinels: [{ task: taskId('a'), seenAt: instant(1), outcome: 'stuck', status: 'blocked' }],
    }
    expect(recapFactsFor(state).present).toEqual([{ task: taskId('a'), outcome: 'stuck', next: null, blocked: true }])
  })

  it('names the one that did not', () => {
    expect(finishedLine(half)).toContain('b')
  })

  it('names nobody when nobody is missing', () => {
    expect(
      finishedLine({
        expected: [taskId('a')],
        present: [landed('a')],
        dropped: [],
        unstarted: [],
        complete: true,
      }),
    ).toContain('1 of 1 tasks wrote a sentinel.')
  })

  /**
   * The whole point of carrying `outcome` and `next`: the assistant answering
   * `build-recap` quotes both into *What ran*, and before this it opened every
   * sentinel file again to read what it had already been handed.
   */
  it('quotes what each finished task said about itself', () => {
    const line = finishedLine({
      expected: [taskId('a')],
      present: [landed('a', 'merged the branch', 'review the PR')],
      dropped: [],
      unstarted: [],
      complete: true,
    })

    expect(line).toContain('merged the branch')
    expect(line).toContain('Next: review the PR')
  })

  it('says so plainly when a task suggested nothing next', () => {
    expect(finishedLine({ ...half, present: [landed('a', 'merged', null)] })).toContain(
      'Next: nothing.',
    )
  })

  it('is a fact rather than a rendering to be re-read', () => {
    // §5.4 — nothing recovers a number by grepping the sentence it was printed into.
    expect(finishedLine(NO_FACTS)).toBe('0 of 0 tasks wrote a sentinel.')
  })
})

/**
 * **Decision 63's escape hatch.** A task that never writes a sentinel used to
 * hold `every()` false forever, so *the run is definitively finished* could not
 * fire on any night that went wrong. `dropped` closes it: the run says it gave
 * up on the name, and why.
 */
describe('a task the run gave up on', () => {
  const gaveUp = (): RunState => ({
    ...seeded(),
    queue: [task('a'), task('b')],
    owed: [taskId('a'), taskId('b')],
    started: [taskId('a'), taskId('b')],
    sentinels: [{ task: taskId('a'), seenAt: instant(1), outcome: 'merged' }],
    abandoned: [{ task: taskId('b'), why: 'budget-exceeded', at: instant(2) }],
  })

  it('lets the run be over', () => {
    expect(recapFactsFor(gaveUp()).complete).toBe(true)
  })

  it('does not let the run be clean', () => {
    expect(isClean(recapFactsFor(gaveUp()))).toBe(false)
  })

  /** Shrinking the denominator would report *1 of 1* on a night that claimed two. */
  it('stays in the count, so nothing reads as a full night', () => {
    expect(finishedLine(recapFactsFor(gaveUp()))).toContain('1 of 2 tasks wrote a sentinel')
  })

  it('carries why, one name at a time', () => {
    const facts = recapFactsFor(gaveUp())

    expect(facts.dropped.map((d) => d.task)).toEqual([taskId('b')])
    expect(facts.dropped[0]?.why).toBe('budget-exceeded')
  })

  it('says it is not a clean run, in prose, naming the reason', () => {
    const line = missingLine(recapFactsFor(gaveUp()))

    expect(line).toContain('not a clean run')
    expect(line).toContain('b')
    expect(line).toContain('ran past its budget')
  })

  /** A task still going is neither present nor dropped, and the run is not over. */
  it('is not the same as one still working', () => {
    const stillGoing: RunState = {
      ...seeded(),
      queue: [task('a'), task('b')],
      owed: [taskId('a'), taskId('b')],
      started: [taskId('a'), taskId('b')],
      sentinels: [{ task: taskId('a'), seenAt: instant(1), outcome: 'merged' }],
    }

    expect(recapFactsFor(stillGoing).complete).toBe(false)
  })
})

describe('a run where everything landed', () => {
  const whole = (): RunState => ({
    ...seeded(),
    queue: [task('a')],
    owed: [taskId('a')],
    started: [taskId('a')],
    sentinels: [{ task: taskId('a'), seenAt: instant(1), outcome: 'merged' }],
  })

  it('is clean', () => {
    expect(isClean(recapFactsFor(whole()))).toBe(true)
  })

  it('says so rather than saying nothing', () => {
    expect(missingLine(recapFactsFor(whole()))).toContain('clean run')
  })
})

describe('a hand-built recap cannot lie about being complete', () => {
  const facts = {
    expected: [taskId('a'), taskId('b')],
    present: [landed('a')],
    dropped: [],
    unstarted: [],
    complete: true,
  }
  const handBuilt = (): RecapData => ({
    counts: { finished: 0, queued: 0, needsHim: 0 },
    ran: [],
    broke: [],
    waiting: [],
    seeds: [],
    carried: [],
    refusedRows: [],
    ambiguities: [],
    settled: null,
    undelivered: [],
    stillGoing: [],
    stopped: null,
    facts,
  })

  it('catches a complete that the two lists do not support', () => {
    expect(validateRecap(handBuilt())).toEqual([
      { kind: 'facts-disagree', field: 'complete', said: true, is: false },
    ])
  })

  it('finds nothing wrong with what recapDataFor produced', () => {
    const state: RunState = {
      ...seeded(),
      owed: [taskId('a')],
      started: [taskId('a')],
      sentinels: [{ task: taskId('a'), seenAt: instant(1), outcome: 'merged' }],
    }
    expect(validateRecap(recapDataFor(state))).toEqual([])
  })
})
