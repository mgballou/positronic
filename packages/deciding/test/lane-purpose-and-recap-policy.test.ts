/**
 * **What a repository may say about its own prompts: a lane's purpose, and how
 * its recap is delivered.**
 *
 * On 27 September the agent repo's `2026-09-27-noon` run was armed for project
 * work, and the noon wake opened by telling it *"This lane changes how you work
 * and nothing else"*. Its recap was then asked for with *"Publish it"*, in a
 * repository that keeps its recaps as local vault pages by its own decision.
 * Both sentences were fixed strings in this package, and neither was the
 * package's to say.
 *
 * Both are config now, and an install that sets neither key reads the prompt
 * it always did — which is asserted here against the text as it stood.
 */

import { describe, expect, it } from 'vitest'

import { ConfigV1, loadConfig } from '../src/config.js'
import type { PromptConfig } from '../src/config.js'
import { MissingPromptSlot, UnexpectedPromptSlot } from '../src/errors.js'
import type { PromptSlots, PromptTemplate, WakeKind } from '../src/prompt.js'
import {
  PURPOSE_UNSTATED,
  fragmentsFor,
  promptFor,
  purposeSlot,
  recapTemplate,
  render,
  templateFor,
} from '../src/prompt.js'

const v1 = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  version: 1,
  agent: { name: 'the-assistant', repo: '/Users/someone/projects/assistant' },
  zone: 'America/New_York',
  lanes: { noon: { cron: '0 12 * * *', until: null, concurrency: 1 } },
  budget: { windowCeilingPct: 85, dollarsPerAgentMinute: 0.08 },
  ...over,
})

const slotsFor = (t: PromptTemplate, over: PromptSlots = {}): PromptSlots => ({
  ...Object.fromEntries(t.needs.map((n) => [n, `<${n}>`])),
  ...over,
})

const WAKES: readonly WakeKind[] = ['midnight-wake', 'noon-wake', 'lane-wake']

const wakeBody = (kind: WakeKind, purpose: string | undefined): string => {
  const t = promptFor(kind)
  return render(t, slotsFor(t, { purpose: purposeSlot(kind, purpose) })).body
}

const PROJECT_WORK = 'This run is for project work the person you work for queued.'

/* ----------------------------------------------------------- the config -- */

describe('lanes.<lane>.purpose', () => {
  const lanePurpose = (purpose: unknown): ReturnType<typeof loadConfig> =>
    loadConfig(
      v1({ lanes: { noon: { cron: '0 12 * * *', until: null, concurrency: 1, purpose } } }),
    )

  it('is absent from a config that says nothing, which is every config before it', () => {
    const out = loadConfig(v1())
    expect(out.kind === 'loaded' ? out.config.lanes['noon']?.purpose : 'set').toBe(undefined)
  })

  it('is read, and trimmed', () => {
    const out = lanePurpose(`  ${PROJECT_WORK} `)
    expect(out.kind === 'loaded' ? out.config.lanes['noon']?.purpose : null).toBe(PROJECT_WORK)
  })

  it('refuses a purpose of more than one line, since it sits inside a paragraph', () => {
    const out = lanePurpose('For project work.\nAnd other things.')
    expect(out.kind).toBe('refused')
    expect(out.kind === 'refused' ? out.why : '').toContain('one line')
  })

  it('refuses an empty purpose rather than rendering nothing', () => {
    expect(lanePurpose('   ').kind).toBe('refused')
  })
})

describe('prompts.recap.deliver', () => {
  const deliver = (recap: unknown): ReturnType<typeof loadConfig> =>
    loadConfig(v1({ prompts: { preamble: '', skills: {}, recap } }))

  it('is absent from a config that says nothing', () => {
    const out = loadConfig(v1())
    expect(out.kind === 'loaded' ? out.config.prompts.recap : 'set').toBe(undefined)
  })

  it.each(['publish', 'local'] as const)('takes %s', (policy) => {
    const out = deliver({ deliver: policy })
    expect(out.kind === 'loaded' ? out.config.prompts.recap?.deliver : null).toBe(policy)
  })

  it('reads an empty recap block as publish, the policy before the key', () => {
    const out = deliver({})
    expect(out.kind === 'loaded' ? out.config.prompts.recap?.deliver : null).toBe('publish')
  })

  it('refuses a policy it does not know', () => {
    expect(deliver({ deliver: 'email' }).kind).toBe('refused')
  })

  it('is in the schema the shell renders an editor from', () => {
    expect(Object.keys(ConfigV1.shape.prompts.def.innerType.shape)).toContain('recap')
  })
})

/* ------------------------------------------------------------ the wakes -- */

describe('a wake with no purpose declared', () => {
  /** The sentence of 27 September, where it stood. */
  it('is the noon sentence it always was, at the head of the queue paragraph', () => {
    expect(wakeBody('noon-wake', undefined)).toContain(
      '\n\nThis lane changes how you work and nothing else. The queue path is <queuePath> ',
    )
  })

  it('is lane-wake’s pointer to where the lane was declared', () => {
    expect(wakeBody('lane-wake', undefined)).toContain(
      '\n\nWhat this lane is for is not written here. It is written where the lane was ' +
        'declared and in the rows themselves, so read those rather than assume this lane ' +
        'is the night or the noon one.\n\n',
    )
  })

  it('adds nothing to midnight, whose wake never said what a night is for', () => {
    expect(wakeBody('midnight-wake', undefined)).toContain(
      'The run id is <runId>.\n\nThe queue is at <queuePath> and it holds',
    )
  })
})

describe.each(WAKES)('%s with a purpose declared', (kind) => {
  const body = wakeBody(kind, PROJECT_WORK)

  it('says it', () => {
    expect(body).toContain(PROJECT_WORK)
  })

  it('no longer says what the wake would have guessed', () => {
    const guessed = PURPOSE_UNSTATED[kind]
    if (guessed !== '') expect(body).not.toContain(guessed)
  })

  it('leaves no doubled space or empty paragraph where the slot sits', () => {
    expect(body).not.toMatch(/ {2}|\n\n\n/)
  })
})

describe('the purpose slot and render’s contract', () => {
  it.each(WAKES)('%s refuses to render without it', (kind) => {
    const t = promptFor(kind)
    const { purpose: _dropped, ...rest } = slotsFor(t)
    expect(() => render(t, rest)).toThrow(MissingPromptSlot.forTemplate(kind, 'purpose'))
  })

  it('is refused on a template that does not carry it', () => {
    const t = promptFor('task-brief')
    expect(() => render(t, slotsFor(t, { purpose: PROJECT_WORK }))).toThrow(
      UnexpectedPromptSlot.forTemplate('task-brief', 'purpose'),
    )
  })
})

/* ------------------------------------------------------------ the recap -- */

const recapBody = (deliver: 'publish' | 'local'): string => {
  const t = recapTemplate(deliver)
  return render(t, slotsFor(t)).body
}

describe('the recap, by policy', () => {
  it('is promptFor’s own template when the policy is publish or absent', () => {
    expect(recapTemplate('publish')).toBe(promptFor('build-recap'))
    expect(recapTemplate()).toBe(promptFor('build-recap'))
    expect(templateFor('build-recap', { preamble: '', skills: {} })).toBe(
      promptFor('build-recap'),
    )
  })

  it('still leads with publishing when the policy is publish', () => {
    const body = recapBody('publish')
    expect(body).toContain('Publish it when appropriate. Record whether it was published')
    expect(body.indexOf('"published"')).toBeLessThan(body.indexOf('"local-only"'))
  })

  it('leads with the local-only receipt when the policy is local', () => {
    const body = recapBody('local')
    expect(body.indexOf('"local-only"')).toBeGreaterThan(-1)
    expect(body.indexOf('"local-only"')).toBeLessThan(body.indexOf('"published"'))
  })

  it('never tells a local repository to publish', () => {
    const local = recapTemplate('local')
    expect(recapBody('local')).not.toContain('Publish it')
    expect(`${local.subject} ${local.directive}`).not.toMatch(/publish/i)
  })

  it('is the same kind, slots and channel either way, so nothing downstream can tell', () => {
    const [publish, local] = [recapTemplate('publish'), recapTemplate('local')]
    expect(local.kind).toBe(publish.kind)
    expect(local.needs).toEqual(publish.needs)
    expect(local.answerVia).toBe(publish.answerVia)
    expect(local.deliverTo).toBe(publish.deliverTo)
  })

  it('is chosen by the config at the call every renderer makes', () => {
    const prompts: PromptConfig = { preamble: '', skills: {}, recap: { deliver: 'local' } }
    expect(templateFor('build-recap', prompts)).toBe(recapTemplate('local'))
    expect(templateFor('noon-wake', prompts)).toBe(promptFor('noon-wake'))
  })
})

describe('the blocks a recap carries, by policy', () => {
  const store = { 'published-page': 'P', 'vault-page': 'V' }

  it('is the published-page block when the recap is published', () => {
    expect(
      fragmentsFor({ preamble: '', skills: {}, fragments: store }, 'build-recap').keys,
    ).toEqual(['published-page'])
  })

  it('is the vault-page block when it is kept local', () => {
    const prompts: PromptConfig = {
      preamble: '',
      skills: {},
      fragments: store,
      recap: { deliver: 'local' },
    }
    expect(fragmentsFor(prompts, 'build-recap').keys).toEqual(['vault-page'])
  })
})
