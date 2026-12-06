/**
 * **FM-US-07: the chat pane answers machine prompts at full context.**
 *
 * 20 September: the chat pane took 63% of all Claude spend, and 78% of its
 * cost was re-reading its own context. The rule: machine prompts go to
 * short-lived helpers. The deciding package has no chat destination at all; a
 * mechanical prompt goes to a helper on its first attempt, and a desk prompt
 * the pane keeps refusing goes to one after `HELPER_AFTER_REFUSALS`.
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { InstallConfig } from '../../apps/cli/src/install-config.js'
import type { DaemonSession } from '../../apps/daemon/src/main.js'
import type { Decided } from '../../packages/deciding/src/decide.js'
import { recapDataFor } from '../../packages/deciding/src/recap.js'
import { fakeHerdr, nightDaemon, row as nightRow } from './support/daemon-night.js'

import { AGENT_NAME_MAX, isHelperName, whyNotAnAgentName } from '../../packages/deciding/src/agent.js'
import { helperArgsFor, helperName } from '../../packages/deciding/src/helper.js'
import { agentName } from '../../packages/deciding/src/primitives.js'
import type { PromptKind } from '../../packages/deciding/src/prompt.js'
import {
  DELIVERY_RULES,
  HELPER_AFTER_REFUSALS,
  PROMPTS_SENT_TO_A_TASK,
  PROMPT_KINDS,
  deliverToFor,
  promptFor,
} from '../../packages/deciding/src/prompt.js'

const mechanical = PROMPT_KINDS.filter((k) => promptFor(k).deliverTo === 'helper')
const deskBound = PROMPT_KINDS.filter(
  (k) =>
    promptFor(k).deliverTo !== 'helper' &&
    promptFor(k).paneBound !== true &&
    !PROMPTS_SENT_TO_A_TASK.includes(k),
)

describe('FM-US-07: machine prompts go to short-lived helpers', () => {
  it('has no delivery rule that names the chat pane', () => {
    expect([...DELIVERY_RULES]).toEqual(['helper', 'waits-for-the-pane'])
  })

  it('sends every mechanical prompt to a helper on its first attempt', () => {
    expect(mechanical).toContain('recover-unknown-state')
    for (const kind of mechanical) expect([kind, deliverToFor(kind, undefined)]).toEqual([kind, 'helper'])
  })

  it('sends a desk prompt the pane keeps refusing to a helper', () => {
    expect(deskBound).toContain('queue-empty')
    const refused = { asks: HELPER_AFTER_REFUSALS, landed: 0 }
    for (const kind of deskBound) expect([kind, deliverToFor(kind, refused)]).toEqual([kind, 'helper'])
  })

  it('starts the helper fresh, bounded and told not to take over the desk', () => {
    const args = helperArgsFor().join(' ')
    expect(args).toContain('short-lived helper')
    expect(args).toContain('Do not take over the standing desk')
    expect(args).toMatch(/--autocompact \S+/)
  })

  it('names the helper apart from the assistant it answers for', () => {
    const name = helperName(agentName('nova'), 'recover-unknown-state')
    expect(String(name)).not.toBe('nova')
    expect(String(name).startsWith('nova-helper-')).toBe(true)
  })

  it('never routes a daemon prompt to the chat pane, on any harness', () => {
    for (const kind of PROMPT_KINDS) {
      expect([kind, deliverToFor(kind, undefined)]).not.toContain('chat')
      expect([kind, deliverToFor(kind, { asks: HELPER_AFTER_REFUSALS, landed: 0 })]).not.toContain(
        'chat',
      )
    }
  })

  it('names a helper apart from an assistant whose name leaves no room for the infix', () => {
    // 24 characters leaves `room === 0`; 25 to 32 leave it negative. Each used to get the assistant's own name back,
    // so the helper would have been handed the chat pane's name.
    for (const length of [24, 25, 28, AGENT_NAME_MAX]) {
      const assistant = agentName('n'.repeat(length))
      const first = helperName(assistant, 'recover-unknown-state')
      const second = helperName(assistant, 'queue-empty')
      expect([length, String(first)]).not.toEqual([length, String(assistant)])
      expect(String(first)).toContain('-helper-')
      expect(String(first).length).toBeLessThanOrEqual(AGENT_NAME_MAX)
      expect(whyNotAnAgentName(String(first))).toBeNull()
      expect(isHelperName(assistant, String(first))).toBe(true)
      // Two helpers at once must not share one name, and one subject keeps one name.
      expect(String(second)).not.toBe(String(first))
      expect(helperName(assistant, 'recover-unknown-state')).toBe(first)
    }
  })
})

/**
 * The desk's ruling of 6 December: the chat pane's share of a night's spend is
 * `chat.spendShare`, 0.35 by default (`DESK_CEILING` in the first instance's
 * `desk_cost.py`, where the pre-cut split was 22% chat). Spend is each
 * session's `cost.total_cost_usd` off the status-line payloads. Past the share,
 * every desk prompt goes to a helper, and the recap says so in one line.
 */
describe('FM-US-07: the chat pane keeps under its share of a night\'s spend (live)', () => {
  let scratch = ''
  beforeEach(async () => { scratch = await mkdtemp(join(tmpdir(), 'positronic-fm-us-07-')) })
  afterEach(async () => { await rm(scratch, { recursive: true, force: true }) })

  /** What a pane's status line writes: a quiet window and the session's spend so far. */
  const payload = (session: string, dollars: number) => JSON.stringify({
    session_id: session,
    cost: { total_cost_usd: dollars },
    rate_limits: { five_hour: { used_percentage: 10, resets_at: (NIGHT + 3_600_000) / 1000 } },
  })
  const NIGHT = Date.UTC(2026, 8, 20, 2, 0)

  /** One tick: the chat and the task pane write what they have spent, and the daemon observes. */
  const spent = async (session: DaemonSession & { readonly home: string }, chat: number, task: number) => {
    const drop = join(session.home, '.claude', 'statusline')
    await writeFile(join(drop, 'w9-p1.json'), payload('chat-session', chat))
    await writeFile(join(drop, 'w1-p1.json'), payload('task-session', task))
    await session.observeTasks()
  }
  const wake = (prompt: PromptKind): Decided => ({ phase: 'dispatching', commands: [{ kind: 'wake', prompt }], events: [] })

  const night = async (edit?: (config: InstallConfig) => void) => {
    const herdr = fakeHerdr({ nova: 'w9:p1', t1: 'w1:p1' })
    const session = await nightDaemon({
      scratch, now: () => NIGHT, herdr, ...(edit === undefined ? {} : { edit }),
      queue: [nightRow('t1', 'claude')], running: [{ task: 't1', pane: 'w1:p1', pool: 'claude' }],
    })
    // The chat had spent $10 before the night began; that is not the night's.
    await spent(session, 10, 2)
    return { herdr, session }
  }

  it('sends desk prompts to the run pane while the chat is under its share', async () => {
    const { herdr, session } = await night()
    try {
      await spent(session, 10.5, 4)
      await session.dispatch(wake('queue-empty'))
      expect(herdr.promptedTo()).toEqual(['nova-runner'])
      expect(recapDataFor(session.state).chatShare).toBeUndefined()
    } finally {
      await session.close()
    }
  })

  it('sends every desk prompt to a helper past the share, and the recap names it', async () => {
    const { herdr, session } = await night()
    try {
      await spent(session, 13, 5)
      await session.dispatch(wake('queue-empty'))
      const [helper] = herdr.promptedTo()
      expect(helper).toMatch(/^nova-helper-/)
      expect(herdr.promptedTo()).not.toContain('nova-runner')
      expect(herdr.promptedTo()).not.toContain('nova')
      expect(recapDataFor(session.state).chatShare).toMatch(/^The chat pane took 38% of the night's spend, past its 35% share \(chat\.spendShare\)/)
    } finally {
      await session.close()
    }
  })

  it('(control) a larger chat.spendShare keeps the same night on the run pane', async () => {
    const { herdr, session } = await night((config) => { config.chat.spendShare = 0.5 })
    try {
      await spent(session, 13, 5)
      await session.dispatch(wake('queue-empty'))
      expect(herdr.promptedTo()).toEqual(['nova-runner'])
      expect(recapDataFor(session.state).chatShare).toBeUndefined()
    } finally {
      await session.close()
    }
  })
})
