import { expect, it } from 'vitest'

import { isCodexEffortHold, whyCodexEffortCannotRun } from '../src/codex-effort.js'
import { EMPTY_RUN_STATE } from '../src/event.js'
import { costPerPoint, dollars, mins, percent, taskId, zone } from '../src/primitives.js'
import { missingLine, recapFactsFor } from '../src/recap.js'

const models = { effortsByName: new Map([
  ['gpt-6.3-astra', ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']],
  ['gpt-5.5', ['low', 'medium', 'high', 'xhigh']],
]) }

it('takes exactly the efforts Codex lists for the model, and names them when it refuses', () => {
  expect(whyCodexEffortCannotRun({ model: 'gpt-6.3-astra', effort: 'persistent' }, models)).toBeNull()
  expect(whyCodexEffortCannotRun({ model: 'GPT-5.5', effort: 'xhigh' }, models)).toBeNull()
  expect(whyCodexEffortCannotRun({ model: 'gpt-5.5' }, models)).toBeNull()

  const typo = whyCodexEffortCannotRun({ model: 'gpt-6.3-astra', effort: 'hihg' }, models)
  expect(typo).toBe('effort-codex: gpt-6.3-astra does not take reasoning effort hihg; it takes low, medium, high, xhigh, max, ultra, persistent')
  expect(isCodexEffortHold(typo ?? '')).toBe(true)
  // `max` is a level every runner shares, and this model still does not list it.
  expect(whyCodexEffortCannotRun({ model: 'gpt-5.5', effort: 'max' }, models))
    .toBe('effort-codex: gpt-5.5 does not take reasoning effort max; it takes low, medium, high, xhigh')
})

it('takes any listed level when the list marks no default', () => {
  expect(whyCodexEffortCannotRun({ effort: 'persistent' }, models)).toBeNull()
  expect(whyCodexEffortCannotRun({ effort: 'hihg' }, models)).toContain("Codex's default model does not take reasoning effort hihg")
})

it('falls back to the shared levels when there is no list for the model', () => {
  for (const [model, list] of [['gpt-6.3-astra', null], ['gpt-local', models], [undefined, null]] as const) {
    const named = model === undefined ? {} : { model }
    expect(whyCodexEffortCannotRun({ ...named, effort: 'max' }, list)).toBeNull()
    expect(whyCodexEffortCannotRun({ ...named, effort: 'hihg' }, list)).toContain('it takes only low, medium, high, xhigh, max')
  }
})

it('lets another endpoint take the shared levels beside the listed ones, and no other word', () => {
  for (const endpoint of [{ envFile: '/x.zsh' }, { arm: 'proxy' }]) {
    expect(whyCodexEffortCannotRun({ ...endpoint, model: 'gpt-5.5', effort: 'max' }, models)).toBeNull()
    expect(whyCodexEffortCannotRun({ ...endpoint, model: 'gpt-6.3-astra', effort: 'persistent' }, models)).toBeNull()
    expect(whyCodexEffortCannotRun({ ...endpoint, model: 'gpt-5.5', effort: 'hihg' }, models)).not.toBeNull()
  }
})

it('says in the recap that the effort held the row, not a directory', () => {
  const task = { id: taskId('typo'), budget: dollars(1), minutes: mins(30), lock: null, brief: 'work' }
  const why = whyCodexEffortCannotRun({ model: 'gpt-5.5', effort: 'max' }, models) ?? ''
  const seed = EMPTY_RUN_STATE({
    zone: zone('UTC'), rate: costPerPoint(1), ceiling: percent(95), deadline: null, concurrency: 1, idleSpan: mins(20), refill: false, recapWait: mins(10),
  })
  const line = missingLine(recapFactsFor({ ...seed, owed: [task.id], queue: [task], heldRows: [{ task: task.id, cwd: '/x', file: '', why }] }))
  expect(line).toContain(`typo — ${why}`)
  expect(line).not.toContain('does not trust')
})
