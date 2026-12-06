import { describe, expect, it } from 'vitest'

import { QueueRowSchema } from '@positronic/records'

import { taskFrom } from '../../../apps/daemon/src/inputs.js'
import { ReviewTiersConfig } from '../src/config.js'
import type { TaskAgentsConfig } from '../src/config.js'
import { decide } from '../src/decide.js'
import { EMPTY_RUN_STATE } from '../src/event.js'
import type { RunState } from '../src/event.js'
import { costPerPoint, instant, mins, percent, taskId, zone } from '../src/primitives.js'
import { applyEdit } from '../src/queue.js'

const NOW = instant(1_787_461_650_000)

const TIERS: ReviewTiersConfig = {
  models: ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5'],
  suggestion: 'test order; not a measurement',
}

/** A queue file's row as the daemon reads it, through the records contract and `taskFrom`. */
const admitted = (fields: Record<string, unknown>) =>
  taskFrom(
    QueueRowSchema.parse({
      id: 'review-it',
      budget: 1,
      minutes: 10,
      lock: null,
      brief: 'queue/briefs/review-it.md',
      workKind: 'review',
      ...fields,
    }),
  )

const stateWith = (
  task: ReturnType<typeof admitted>,
  reviewTiers: ReviewTiersConfig | null = TIERS,
  taskAgents?: TaskAgentsConfig,
): RunState => ({
  ...EMPTY_RUN_STATE({
    zone: zone('America/New_York'),
    rate: costPerPoint(0.39),
    ceiling: percent(85),
    deadline: instant(1_787_486_400_000),
    concurrency: 3,
    idleSpan: mins(20),
    refill: false,
    recapWait: mins(10),
    ...(reviewTiers === null ? {} : { reviewTiers }),
  }),
  phase: 'dispatching',
  queue: [task],
  ...(taskAgents === undefined ? {} : { taskAgents }),
})

const startOf = (state: RunState) =>
  decide(state, NOW).commands.find((command) => command.kind === 'start-task')

const refusalOf = (state: RunState) =>
  decide(state, NOW).events.find((event) => event.kind === 'run.no_room')

describe('a review row starts on the tier above its author', () => {
  it('starts a review of sonnet-written code on opus, and records it', () => {
    const state = stateWith(admitted({ authorModel: 'claude-sonnet-5-5' }))
    const decision = decide(state, NOW)

    expect(startOf(state)).toMatchObject({
      kind: 'start-task',
      routing: { workKind: 'review', model: 'claude-opus-5-5' },
    })
    expect(decision.events).toContainEqual(
      expect.objectContaining({ kind: 'routing.resolved', task: 'review-it', model: 'claude-opus-5-5' }),
    )
  })

  it('moves the reviewer with the author: haiku-written code is reviewed on sonnet', () => {
    const state = stateWith(admitted({ authorModel: 'claude-haiku-5-5' }))

    expect(startOf(state)).toMatchObject({ routing: { model: 'claude-sonnet-5-5' } })
  })

  it('beats a model the row names for itself', () => {
    const state = stateWith(
      admitted({ authorModel: 'claude-haiku-5-5', agent: { kind: 'claude', model: 'claude-haiku-5-5' } }),
    )

    expect(startOf(state)).toMatchObject({ routing: { model: 'claude-sonnet-5-5' } })
  })

  it('leaves other work kinds and their authors alone', () => {
    const state = stateWith(admitted({ workKind: 'code', authorModel: 'claude-sonnet-5-5' }))

    expect(startOf(state)).toMatchObject({ routing: { workKind: 'code', model: 'opus' } })
  })
})

describe('a review row that cannot be ranked is refused, not started', () => {
  it.each([
    ['omits the author model', {}, TIERS],
    ['names a model the list does not rank', { authorModel: 'gpt-9-unranked' }, TIERS],
    ['names the top tier, which has nothing above it', { authorModel: 'claude-opus-5-5' }, TIERS],
  ])('refuses a row that %s', (_name, fields, tiers) => {
    const state = stateWith(admitted(fields), tiers)

    expect(startOf(state)).toBeUndefined()
    expect(refusalOf(state)).toMatchObject({ task: 'review-it', why: 'review-tier-refused' })
  })

  it('refuses every review row while no review tier list is configured', () => {
    const state = stateWith(admitted({ authorModel: 'claude-sonnet-5-5' }), null)

    expect(startOf(state)).toBeUndefined()
    expect(refusalOf(state)).toMatchObject({ why: 'review-tier-refused' })
  })

})

describe("a reviewer the row's runner chain cannot start is refused", () => {
  it('refuses a reviewer the admitted runner cannot start', () => {
    const cross = { models: ['gpt-6.1-luna', 'claude-opus-5-5'], suggestion: 'test order; not a measurement' }
    const state = stateWith(
      admitted({ authorModel: 'gpt-6.1-luna', agent: { kind: 'codex', model: 'gpt-6.1-luna' } }),
      cross,
    )

    expect(startOf(state)).toBeUndefined()
    expect(refusalOf(state)).toMatchObject({ why: 'review-tier-refused' })
  })

  it('refuses a Claude author whose reviewer tier is a Codex model on the default Claude runner', () => {
    const cross = { models: ['claude-sonnet-5-5', 'gpt-6.1-sol'], suggestion: 'test order; not a measurement' }
    const state = stateWith(admitted({ authorModel: 'claude-sonnet-5-5' }), cross)

    expect(startOf(state)).toBeUndefined()
    expect(refusalOf(state)).toMatchObject({ why: 'review-tier-refused' })
  })

  it('refuses when any link of the chain, not only the first, cannot start the reviewer', () => {
    const state = stateWith(
      admitted({
        authorModel: 'claude-sonnet-5-5',
        agent: [
          { kind: 'claude', model: 'claude-sonnet-5-5' },
          { kind: 'codex', model: 'gpt-6.1-luna' },
        ],
      }),
      TIERS,
      { default: {}, byClass: {} },
    )

    expect(startOf(state)).toBeUndefined()
    expect(refusalOf(state)).toMatchObject({ why: 'review-tier-refused' })
  })

  it('refuses a review whose author is listed twice in the tier list', () => {
    const twice = { models: ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-sonnet-5-5'], suggestion: 'x' }

    expect(refusalOf(stateWith(admitted({ authorModel: 'claude-sonnet-5-5' }), twice))).toMatchObject({
      why: 'review-tier-refused',
    })
    expect(ReviewTiersConfig.safeParse(twice).success).toBe(false)
  })

  it('refuses a reviewer on an arm link that never vouched for that model', () => {
    const state = stateWith(
      admitted({
        authorModel: 'claude-sonnet-5-5',
        agent: { kind: 'codex', model: 'gpt-6.1-luna', arm: 'x' },
      }),
    )

    expect(startOf(state)).toBeUndefined()
    expect(refusalOf(state)).toMatchObject({ why: 'review-tier-refused' })
  })

  it('lets an amend set the author model on a refused row, after which it starts', () => {
    const task = admitted({})
    const edit = applyEdit([{ kind: 'pending', task }], {
      kind: 'amend',
      task: taskId('review-it'),
      patch: { authorModel: 'claude-haiku-5-5' },
      origin: { kind: 'human', via: 'cli' },
    })
    expect(edit.kind).toBe('applied')
    const amended = edit.kind === 'applied' ? edit.queue[0]?.task : undefined
    expect(amended?.authorModel).toBe('claude-haiku-5-5')
    expect(startOf(stateWith(amended ?? task))).toMatchObject({ routing: { model: 'claude-sonnet-5-5' } })
  })

  it('refuses an empty author model at the queue row', () => {
    expect(
      QueueRowSchema.safeParse({
        id: 'review-it', budget: 1, minutes: 10, lock: null, brief: 'b.md', workKind: 'review', authorModel: '',
      }).success,
    ).toBe(false)
  })
})
