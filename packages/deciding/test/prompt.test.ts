import { describe, expect, it } from 'vitest'

import { MissingPromptSlot, UnexpectedPromptSlot } from '../src/errors.js'
import { ControlFileSchema, SentinelSchema } from '@positronic/records'
import type { PromptKind, PromptSlots, PromptTemplate } from '../src/prompt.js'
import { runnerRefill } from '../src/roles.js'
import { PROMPT_KINDS, placeholdersOf, promptFor, render, skillFor } from '../src/prompt.js'

/** The stand-in agent names the tests use. A template names its agent only through a slot. */
const FORBIDDEN = /atlas|vega/i

const slotsFor = (t: PromptTemplate): PromptSlots =>
  Object.fromEntries(t.needs.map((n) => [n, `<${n}>`]))

const ANSWERING: readonly PromptKind[] = PROMPT_KINDS.filter(
  (k) => promptFor(k).answerVia === 'control-file',
)

const RECOVERIES: readonly PromptKind[] = ANSWERING.filter((k) => k !== 'build-recap')

describe('the prompt kinds', () => {
  it('are §5.3 eighteen, with the task prompts among them', () => {
    expect([...PROMPT_KINDS]).toEqual([
      'midnight-wake',
      'noon-wake',
      'lane-wake',
      'first-wake',
      'build-recap',
      'loop-crashed',
      'loop-stalled',
      'orphan-adopted',
      'window-exhausted',
      'nothing-fits',
      'feed-queue',
      'resume-after-limit',
      'continue-after-limit',
      'quiet-task',
      'agent-blocked',
      'credentials-locked',
      'harness-unreachable',
      'queue-empty',
      'queue-refused',
      'budget-exceeded',
      'instruction-uncaptured',
      'recover-unknown-state',
      'source-failed',
      'precondition-expired',
      'task-brief',
      'sentinel-refused',
      'status-check',
      'approach-change',
      'wrap-up',
    ])
  })

  it('carry no repeats', () => {
    expect(new Set(PROMPT_KINDS).size).toBe(PROMPT_KINDS.length)
  })
})

describe.each(PROMPT_KINDS)('the %s template', (kind) => {
  const t = promptFor(kind)

  it('answers to its own kind', () => {
    expect(t.kind).toBe(kind)
  })

  it('carries a subject', () => {
    expect(t.subject.length).toBeGreaterThan(0)
  })

  it('carries a body', () => {
    expect(t.body.length).toBeGreaterThan(0)
  })

  it('carries a directive', () => {
    expect(t.directive.length).toBeGreaterThan(0)
  })

  it('declares exactly the slots its body uses', () => {
    expect([...t.needs].sort()).toEqual([...placeholdersOf(t.body)].sort())
  })

  it('declares each slot once', () => {
    expect(new Set(t.needs).size).toBe(t.needs.length)
  })

  it('keeps placeholders out of the subject', () => {
    expect(placeholdersOf(t.subject)).toEqual([])
  })

  it('keeps placeholders out of the directive', () => {
    expect(placeholdersOf(t.directive)).toEqual([])
  })

  it('leaves no placeholder behind when rendered with exactly its slots', () => {
    expect(placeholdersOf(render(t, slotsFor(t)).body)).toEqual([])
  })

  it('fills every slot it was given', () => {
    expect(render(t, slotsFor(t)).body).toContain(`<${t.needs[0] ?? 'nothing'}>`)
  })

  it('never names the assistant', () => {
    expect(FORBIDDEN.test(`${t.subject} ${t.body} ${t.directive}`)).toBe(false)
  })

  it('names no path into the assistant repo', () => {
    expect(t.body).not.toContain('~/projects/')
  })
})

describe.each(ANSWERING)('the %s answer', (kind) => {
  const t = promptFor(kind)

  it('is answered through a file rather than a reply', () => {
    expect(t.body).toContain('{answerPath}')
  })

  it('tells the agent not to reply in prose', () => {
    expect(t.body.toLowerCase()).toContain('prose')
  })

  it('selects the target instance when submitting through the CLI', () => {
    expect(t.body).toContain('--instance "${POSITRONIC_INSTANCE:?set the instance name}"')
  })

  it('shows complete control-file examples accepted by the shared schema', () => {
    const body = render(t, slotsFor(t)).body
    const examples = [...body.matchAll(/^  \{\n[\s\S]*?^  \}$/gm)].map(([example]) => JSON.parse(example!) as unknown)
    expect(examples.length).toBeGreaterThan(0)
    for (const example of examples) {
      const parsed = ControlFileSchema.safeParse(example)
      expect(parsed.success).toBe(true)
      if (parsed.success && parsed.data.kind === 'recovery') {
        expect(parsed.data.promptId).not.toBe(parsed.data.answers)
      }
    }
  })
})

describe.each(RECOVERIES)('the %s recovery', (kind) => {
  const t = promptFor(kind)

  it('says a hotfix is never code', () => {
    expect(t.body).toContain('never code')
  })
})

describe('the escalation prompt', () => {
  const t = promptFor('recover-unknown-state')

  it('carries the state', () => {
    expect(t.needs).toContain('state')
  })

  it('carries the fault', () => {
    expect(t.needs).toContain('fault')
  })

  it('carries the attempts already made', () => {
    expect(t.needs).toContain('attempts')
  })

  it('carries the outstanding work', () => {
    expect(t.needs).toContain('outstanding')
  })

  it('carries how much window is left', () => {
    expect(t.needs).toContain('windowLeft')
  })

  it('carries the last events', () => {
    expect(t.needs).toContain('events')
  })

  it('carries the path to write the answer to', () => {
    expect(t.needs).toContain('answerPath')
  })

  it('directs the agent to keep the run going', () => {
    expect(t.directive).toContain('keep the run going')
  })

  it('forbids a report', () => {
    expect(t.body).toContain('Do not write a report')
  })

  it('does not ask for proposal fields the control schema cannot store', () => {
    expect(t.body).not.toContain('`what`')
    expect(t.body).not.toContain('"proposal"')
    expect(t.body).not.toContain('"detect"')
    expect(t.body).not.toContain('"handle"')
    expect(t.body).not.toContain('"evidence"')
  })
})

describe('the uncaptured-instruction prompt', () => {
  const t = promptFor('instruction-uncaptured')

  it('asks its one question', () => {
    expect(t.body).toContain(
      'was anything said about how the loop works that is not now in a tracked file?',
    )
  })

  it('says what it is, in those words', () => {
    expect(t.body).toContain('a check, not a guarantee')
  })

  it('reads the session transcript', () => {
    expect(t.needs).toEqual(['transcriptPath'])
  })
})

/**
 * M6-01 — the noon lane is the one with no cutoff, and the shell renders that
 * as `no cutoff`. Every sentence carrying the slot has to read as English with
 * that value in it and not only with a time; `window-exhausted`, `feed-queue`
 * and `queue-empty` all fire on that lane.
 */
const CARRIES_UNTIL: readonly PromptKind[] = PROMPT_KINDS.filter((k) =>
  promptFor(k).needs.includes('until'),
)

describe('the templates that name a deadline', () => {
  it('are the three wakes and the four that fire mid-run', () => {
    expect([...CARRIES_UNTIL]).toEqual([
      'midnight-wake',
      'noon-wake',
      'lane-wake',
      'window-exhausted',
      'nothing-fits',
      'feed-queue',
      'queue-empty',
    ])
  })
})

describe.each(CARRIES_UNTIL)('the %s template, on a lane with no cutoff', (kind) => {
  const t = promptFor(kind)
  const withNone = render(t, { ...slotsFor(t), until: 'no cutoff' }).body

  it('names the deadline as a labelled value', () => {
    expect(withNone).toContain('Deadline: no cutoff.')
  })

  it('puts no preposition in front of it', () => {
    for (const broken of [
      'until no cutoff',
      'and no cutoff',
      'to no cutoff',
      'at no cutoff',
      'is no cutoff',
      'here and no cutoff',
    ]) {
      expect(withNone, broken).not.toContain(broken)
    }
  })

  it('reads the same way when the lane has one', () => {
    const withTime = render(t, { ...slotsFor(t), until: '2026-08-25T08:00:00.000Z' }).body
    expect(withTime).toContain('Deadline: 2026-08-25T08:00:00.000Z.')
  })
})

describe('the first-wake prompt', () => {
  const t = promptFor('first-wake')

  it('says what it is, in its subject', () => {
    expect(t.subject).toBe('This is the first time this assistant has woken.')
  })

  it('carries the clock, the repo, the lanes and the config', () => {
    expect([...t.needs]).toEqual(['now', 'repo', 'lanes', 'config'])
  })

  it('says the event log is empty', () => {
    expect(t.body).toContain('The event log is empty')
  })

  it('wants no control file back, because the answer is a set of tracked files', () => {
    expect(t.answerVia).toBe('none')
  })

  it('waits for the pane rather than opening a helper', () => {
    expect(t.deliverTo).toBe('waits-for-the-pane')
  })

  it('asks, then writes, then queues', () => {
    expect(t.directive).toBe(
      'Ask, then write what you learn into tracked files, and queue the first run.',
    )
  })

  it('says the answers go into tracked files rather than into the conversation', () => {
    expect(t.body).toContain('tracked files')
  })

  it('ends the first wake with work queued', () => {
    expect(t.body).toContain('The first lane to wake needs a queue')
  })
})

describe('the agent-blocked prompt', () => {
  it('goes directly to a helper with the dialog evidence', () => {
    expect(promptFor('agent-blocked').deliverTo).toBe('helper')
  })
})

describe('the recap prompt', () => {
  const t = promptFor('build-recap')

  it('keeps the receipt within the schema fields', () => {
    expect(t.body).not.toContain('"localPath"')
    expect(t.body).not.toContain('"why"')
    expect(t.body).toContain('positronic answer --file')
    expect(t.body).toContain('--instance')
  })

  it('treats a local-only recap as a success', () => {
    expect(t.body).toContain('local-only')
  })
})

describe('rendering', () => {
  const t = promptFor('credentials-locked')

  it('refuses a missing slot rather than leaving a blank', () => {
    expect(() => render(t, { answerPath: '/x' })).toThrow(
      MissingPromptSlot.forTemplate('credentials-locked', 'op'),
    )
  })

  it('refuses a slot the template does not use', () => {
    expect(() =>
      render(t, { op: 'push', answerPath: '/x', promptId: 'p-1', runId: 'r-1', extra: 'no' }),
    ).toThrow(UnexpectedPromptSlot.forTemplate('credentials-locked', 'extra'))
  })

  it('substitutes every occurrence of a repeated slot', () => {
    const recap = promptFor('build-recap')
    const out = render(recap, {
      runId: 'r-1',
      recap: 'midnight',
      finished: '2 of 2 tasks wrote a sentinel.',
      missing: 'Every task the run claimed wrote a sentinel.',
      localPath: '/p',
      answerPath: '/a',
    })
    expect(out.body.split('/p').length - 1).toBe(1)
  })

  it('carries the kind through', () => {
    expect(render(t, slotsFor(t)).kind).toBe('credentials-locked')
  })

  it('carries the directive through unrendered', () => {
    expect(render(t, slotsFor(t)).directive).toBe(t.directive)
  })

  /**
   * M6 §1 — the seam is one prompt, and it used to cross without naming what
   * should answer it.
   */
  it('names no skill when the map routes the kind nowhere', () => {
    expect(render(t, slotsFor(t)).skill).toBe(null)
  })

  it('leaves the directive alone when no skill is named', () => {
    expect(render(t, slotsFor(t), '', null).directive).toBe(t.directive)
  })

  it('carries the skill it was routed to', () => {
    expect(render(t, slotsFor(t), '', 'answering-credentials-locked').skill).toBe(
      'answering-credentials-locked',
    )
  })

  it('says which skill answers, after the directive', () => {
    expect(render(t, slotsFor(t), '', 'answering-credentials-locked').directive).toBe(
      `${t.directive} Answer with the \`answering-credentials-locked\` skill.`,
    )
  })

  it('keeps the skill sentence out of the body', () => {
    expect(render(t, slotsFor(t), '', 'answering-credentials-locked').body).not.toContain(
      'Answer with the',
    )
  })

  it('carries the answer channel through', () => {
    expect(render(t, slotsFor(t)).answerVia).toBe('control-file')
  })

  it('says to stop explicitly when no more work is coming', () => {
    const queueEmpty = promptFor('queue-empty')
    // The run pane's part of the ask; an idle pool's helper gets the planner's, which ends no run.
    const body = render(queueEmpty, { ...slotsFor(queueEmpty), refill: runnerRefill }).body
    expect(body).toContain('write a `stop` control file')
    expect(body).toContain('empty `recovered` answer does not end the run')
  })

  it('ships no preamble of its own', () => {
    expect(render(t, slotsFor(t)).preamble).toBe('')
  })

  it('carries the preamble config supplies', () => {
    expect(render(t, slotsFor(t), 'run every read through the raw proxy').preamble).toBe(
      'run every read through the raw proxy',
    )
  })
})

describe('rendering', () => {
  const t = promptFor('credentials-locked')

  it('applies a legacy string preamble to either recipient', () => {
    const preamble = 'run every read through the raw proxy'

    expect(
      render(promptFor('task-brief'), slotsFor(promptFor('task-brief')), preamble).preamble,
    ).toBe(preamble)
    expect(
      render(promptFor('queue-empty'), slotsFor(promptFor('queue-empty')), preamble).preamble,
    ).toBe(preamble)
  })

  it('chooses a recipient-specific preamble from the prompt kind', () => {
    const preamble = { task: 'for the task agent', assistant: 'for the owner' }

    expect(
      render(promptFor('task-brief'), slotsFor(promptFor('task-brief')), preamble).preamble,
    ).toBe('for the task agent')
    expect(
      render(promptFor('queue-empty'), slotsFor(promptFor('queue-empty')), preamble).preamble,
    ).toBe('for the owner')
  })

  /**
   * 24 September. A `atlas-notes-log` agent read the sentinel rule twice and
   * the two disagreed: the brief said to write a legacy path by hand with three fields, the preamble said to use a script and carry a
   * fourth. When the preamble names the sentinel, the brief says only that
   * one exists; how to write one, and what to spend, belong to the preamble.
   */
  it('task-brief names the sentinel and leaves how to write it to the preamble', () => {
    const brief = promptFor('task-brief')
    const body = render(brief, slotsFor(brief), 'write the sentinel with the script').body

    expect(body).toMatch(/sentinel/i)
    expect(body).not.toMatch(/var\/dispatch|\.json|"outcome"|"next"/)
    expect(body).not.toMatch(/spend|ration/i)
  })

  /**
   * Core defaults `prompts.preamble` to empty, so pointing at the preamble
   * would leave an install with none never told where the sentinel goes — and
   * a run that never sees one never sees its task finish.
   */
  it('task-brief states the sentinel rule itself when the preamble is empty', () => {
    const brief = promptFor('task-brief')
    const body = render(brief, { task: 'sample-task', brief: 'brief.md' }, '').body

    expect(body).toContain('$XDG_STATE_HOME/positronic/<name>/sentinels/sample-task.json')
    expect(body).not.toContain('preamble')
    expect(body).toContain('record its real command and relevant output in a passing self-check')
    expect(body).toContain('Record only checks you actually ran')
    const example = body.match(/`(\{ "task".*?\})`/)?.[1]
    expect(example).toBeDefined()
    expect(SentinelSchema.safeParse(JSON.parse(example ?? '{}') as unknown).success).toBe(true)
  })

  it('task-brief states the rule when the preamble is present but says nothing of it', () => {
    const brief = promptFor('task-brief')
    const preamble = { task: 'run every read through the raw proxy', assistant: 'the sentinel' }

    expect(render(brief, slotsFor(brief), preamble).body).toContain(
      '$XDG_STATE_HOME/positronic/<name>/sentinels/<task>.json',
    )
  })

  it('task-brief needs the same slots whichever paragraph it closes with', () => {
    const brief = promptFor('task-brief')

    expect(render(brief, slotsFor(brief), '').body).not.toMatch(/\{[a-zA-Z]+\}/)
    expect(render(brief, slotsFor(brief), 'the sentinel').body).not.toMatch(/\{[a-zA-Z]+\}/)
  })

  it('keeps the preamble out of the body', () => {
    expect(render(t, slotsFor(t), 'a preamble').body).not.toContain('a preamble')
  })
})

describe('reading placeholders', () => {
  it('finds a slot', () => {
    expect(placeholdersOf('a {one} b')).toEqual(['one'])
  })

  it('reports a repeated slot once', () => {
    expect(placeholdersOf('{one} {one}')).toEqual(['one'])
  })

  it('keeps first-seen order', () => {
    expect(placeholdersOf('{b} {a}')).toEqual(['b', 'a'])
  })

  it('ignores a json object', () => {
    expect(placeholdersOf('{ "kind": "recovered" }')).toEqual([])
  })

  it('ignores an empty brace pair', () => {
    expect(placeholdersOf('{}')).toEqual([])
  })
})

describe('the skill a kind is routed to', () => {
  it('is what the config names', () => {
    expect(
      skillFor(
        { preamble: '', skills: { 'queue-empty': 'refilling-the-queue' } },
        'queue-empty',
      ),
    ).toBe('refilling-the-queue')
  })

  it('is null when the config names none', () => {
    expect(skillFor({ preamble: '', skills: {} }, 'queue-empty')).toBe(null)
  })

  it('reads the map the runtime uses rather than a second one', () => {
    const config = { preamble: '', skills: { 'build-recap': 'writing-recaps' } }
    expect(
      render(
        promptFor('build-recap'),
        {
          runId: 'r-1',
          recap: 'midnight',
          finished: '2 of 2 tasks wrote a sentinel.',
          missing: 'Every task the run claimed wrote a sentinel.',
          localPath: '/p',
          answerPath: '/a',
        },
        config.preamble,
        skillFor(config, 'build-recap'),
      ).directive,
    ).toContain('Answer with the `writing-recaps` skill.')
  })
})
