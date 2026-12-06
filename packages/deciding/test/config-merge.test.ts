import { describe, expect, it } from 'vitest'

import { loadConfig } from '../src/config.js'

const config = (merge?: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  version: 1,
  agent: { name: 'the-assistant', repo: '/Users/someone/projects/assistant' },
  zone: 'America/New_York',
  lanes: {},
  budget: { windowCeilingPct: 85, dollarsPerAgentMinute: 0.08 },
  ...(merge === undefined ? {} : { merge }),
  ...extra,
})

describe('repository merge setting', () => {
  it('leaves engine merge disabled when no setting is present', () => {
    const loaded = loadConfig(config())

    expect(loaded.kind === 'loaded' ? loaded.config.merge : 'refused').toBeUndefined()
  })

  it.each(['on-green', 'after-review'] as const)('loads %s for a repo', (setting) => {
    const loaded = loadConfig(config({ 'owner/target': setting }))

    expect(loaded.kind === 'loaded' ? loaded.config.merge?.['owner/target'] : null).toBe(setting)
  })

  it('holds a different setting for each target repo', () => {
    const merge = { 'owner/merged': 'on-green', 'owner/reviewed': 'after-review' }
    const loaded = loadConfig(config(merge))

    expect(loaded.kind === 'loaded' ? loaded.config.merge : null).toEqual(merge)
  })

  it('refuses an unsupported merge setting', () => {
    expect(loadConfig(config({ 'owner/target': 'always' }))).toMatchObject({ kind: 'refused' })
  })

  it('refuses a merge key that is not a GitHub owner/name', () => {
    expect(loadConfig(config({ target: 'on-green' }))).toMatchObject({ kind: 'refused' })
  })

  it('refuses the old single scalar, which cannot differ by repo', () => {
    expect(loadConfig(config('on-green'))).toMatchObject({ kind: 'refused' })
  })

  it('treats an undeclared key as it did before the merge block', () => {
    expect(loadConfig(config(undefined, { notAKey: 'on-green' }))).toMatchObject({ kind: 'loaded' })
  })
})
