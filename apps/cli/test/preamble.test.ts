import { expect, test } from 'vitest'
import { preamble } from '../src/preamble.js'
import { checkBrief } from '../../../packages/deciding/src/brief-check.js'

test('the task preamble passes the brief check', () => {
  const result = checkBrief(preamble({ folder: '/work/project' } as never))
  expect(result).toMatchObject({ ok: true, refusals: [] })
})

test('the task preamble tells agents to record checks they actually ran', () => {
  const prompt = preamble({ folder: '/work/project' } as never)

  expect(prompt).toContain('include a passing self-check in its `checks` array')
  expect(prompt).toContain('Record only checks you actually ran')
})

test('the task preamble asks for an explicitly named full flow', () => {
  const prompt = preamble({ folder: '/work/project' } as never)

  expect(prompt).toContain('If the brief names a `Full flow: <name>`')
  expect(prompt).toContain('include a passing `full-flow` check with that exact name')
})

test('the task preamble tells agents to name files on each finding', () => {
  const prompt = preamble({ folder: '/work/project' } as never)
  const findingsSection = prompt.slice(prompt.indexOf('## Findings'))

  expect(findingsSection).toContain('"files"')
})

test('only task agents get the Git commands', () => {
  const config = { folder: '/work/project' } as never
  for (const cmd of ['positronic commit -m', 'positronic push', 'positronic pr open']) {
    expect(preamble(config)).toContain(cmd)
    expect(preamble(config, undefined, 'run-pane')).not.toContain(cmd)
    expect(preamble(config, undefined, 'chat-pane')).not.toContain(cmd)
  }
})
