import { describe, expect, it } from 'vitest'

import { mapLegacyConfig, parseLegacyPathMap } from '../src/legacy-config.js'

/** The legacy shape an install whose `agent.name` is its run pane has, cut to the fields the mapper reads. */
const legacy = (name: string) => ({
  agent: { name, model: 'claude-opus-5-5' },
  models: { opus: { lane: 'claude', model: 'claude-opus-5-5' } },
  lanes: {},
})

const map = (name: string) => mapLegacyConfig(legacy(name), '/neutral/sample', '/neutral/home').config

it('seeds the migrated Claude window from its pool ceiling or the default', () => {
  expect(map('sample').seeds.ceiling).toBe(85)
  const source = { ...legacy('sample'), pools: { claude: { concurrency: 2, budget: { shape: 'window', ceilingPct: 95 } } } }
  expect(mapLegacyConfig(source, '/neutral/sample', '/neutral/home').config.seeds.ceiling).toBe(95)
})

describe('legacy agent name', () => {
  it('names the instance for the agent, not for its run pane', () => {
    const config = map('sample-runner')

    expect(config.name).toBe('sample')
    expect(config.session).toBe('sample')
    expect(config.roots['claude']).toBe('/neutral/home/.config/positronic/sample/claude')
  })

  it('leaves a legacy name that is already the agent name unchanged', () => {
    expect(map('Sample').name).toBe('sample')
  })

  it('strips only the one trailing suffix', () => {
    expect(map('sample-runner-runner').name).toBe('sample-runner')
  })
})

describe('legacy pool agent', () => {
  // How the old engine starts its Claude pool's panes, as the instance this adopt serves writes it.
  const withAgent = {
    ...legacy('sample'),
    pools: { claude: { concurrency: 8, agent: { permissionMode: 'auto', settings: '/neutral/home/.claude/unattended-settings.json' } } },
  }

  it('carries the permission mode and settings file when no path map is given', () => {
    const { config, unmapped } = mapLegacyConfig(withAgent, '/neutral/sample', '/neutral/home')

    expect(config.pools?.['claude']).toEqual({
      concurrency: 8, agent: { permissionMode: 'auto', settings: '/neutral/home/.claude/unattended-settings.json' },
    })
    expect(unmapped.filter(field => field.startsWith('pools.claude'))).toEqual([])
  })

  it('leaves the agent unmapped when a path map is given, since its settings path would need translating', () => {
    const pathMap = parseLegacyPathMap({ roots: [{ from: '/neutral/home', to: '/mapped/home' }], exclude: ['pools.claude.agent.settings'] })
    // The map must use its root, so the source names one more path under it.
    const { config, unmapped } = mapLegacyConfig({ ...withAgent, channel: { repo: '/neutral/home/channel' } }, '/neutral/sample', '/neutral/home', pathMap)

    expect(config.pools?.['claude']).toEqual({ concurrency: 8 })
    expect(unmapped).toEqual(expect.arrayContaining(['pools.claude.agent.permissionMode', 'pools.claude.agent.settings']))
  })

  it('refuses a settings file that is not an absolute path', () => {
    const relative = { ...withAgent, pools: { claude: { concurrency: 8, agent: { settings: '~/.claude/unattended-settings.json' } } } }

    expect(() => mapLegacyConfig(relative, '/neutral/sample', '/neutral/home')).toThrow(/pools\.claude\.agent\.settings/)
  })
})

describe('legacy agy pool', () => {
  // The old engine names agy's models only on its pool, never under `models`.
  const withAgy = (models: unknown) => ({
    ...legacy('sample'),
    pools: { claude: { concurrency: 2 }, agy: { concurrency: 1, models } },
  })

  it('carries the pool models agy routes need and makes agy a task harness', () => {
    const { config, unmapped } = mapLegacyConfig(withAgy(['gemini-4-hydrogen-low', 'gemini-4-hydrogen-high']), '/neutral/sample', '/neutral/home')

    expect(config.pools?.['agy']).toEqual({ concurrency: 1, models: ['gemini-4-hydrogen-low', 'gemini-4-hydrogen-high'] })
    expect(config.tasks.harnesses).toEqual(['claude', 'agy'])
    expect(config.integrations).toContainEqual({ name: 'agy', harness: 'agy', modelFamilies: ['gemini-4-hydrogen-low', 'gemini-4-hydrogen-high'] })
    expect(unmapped.filter(field => field.startsWith('pools.agy'))).toEqual([])
  })

  it('refuses a pool model that is not a plain id', () => {
    expect(() => mapLegacyConfig(withAgy(['gemini 4']), '/neutral/sample', '/neutral/home')).toThrow(/pools\.agy\.models/)
  })
})

describe('legacy prompts', () => {
  // The old engine's run pane opened every prompt with `preamble.assistant` and was told which skill
  // answers each kind; Positronic's run-pane prompts now carry both.
  const withPrompts = {
    ...legacy('sample'),
    prompts: {
      preamble: { task: 'Write the sentinel last.', assistant: 'You are the desk.' },
      fragments: { 'pixel-art': 'Use the palette.' },
      skills: { 'lane-wake': 'waking-in-a-lane', 'build-recap': 'writing-recaps', 'Bad Key': 'ignored' },
    },
  }

  it('carries both preambles, the fragments and the skill map, and leaves none of them unmapped', () => {
    const { config, unmapped } = mapLegacyConfig(withPrompts, '/neutral/sample', '/neutral/home')

    expect(config.prompts).toEqual({
      task: 'Write the sentinel last.',
      assistant: 'You are the desk.',
      fragments: { 'pixel-art': 'Use the palette.' },
      skills: { 'lane-wake': 'waking-in-a-lane', 'build-recap': 'writing-recaps' },
    })
    expect(unmapped.filter((field) => field.startsWith('prompts.') && field !== 'prompts.skills.Bad Key')).toEqual([])
  })
})

describe('legacy herdr session', () => {
  const withSocket = (socket: string) => mapLegacyConfig({ ...legacy('sample'), herdr: { socket } }, '/neutral/sample', '/neutral/home')

  it("keeps the panes in herdr's default session when the old engine used herdr's own socket", () => {
    // Writing the name alone made start build a second desk in a session nobody uses.
    const { config, unmapped } = withSocket('/neutral/home/.config/herdr/herdr.sock')
    expect(config.session).toBe('default')
    expect(unmapped).not.toContain('herdr.socket')
  })

  it('takes a named session from its socket, and the instance name from any other socket', () => {
    expect(withSocket('~/.config/herdr/sessions/desk-two/herdr.sock').config.session).toBe('desk-two')
    expect(withSocket('/elsewhere/herdr.sock').config.session).toBe('sample')
    expect(withSocket('/elsewhere/herdr.sock').unmapped).toContain('herdr.socket')
  })
})

describe('legacy task agents', () => {
  const byClass = {
    probe: { model: 'claude-haiku-5-5', pool: 'claude' },
    code: [{ model: 'claude-opus-5-5[1m]', effort: 'high', pool: 'claude' }, { model: 'gpt-6.2-sol', pool: 'codex', kind: 'codex' }],
  }

  it('carries each class runner, chain and the pane environment, so a row with no agent of its own gets a model', () => {
    // 2 of 16 morning rows named no agent and started with no model.
    const { config, unmapped } = mapLegacyConfig({ ...legacy('sample'), taskAgents: { default: { env: { ZDOTDIR: '/neutral/sample/zdot' } }, byClass } }, '/neutral/sample', '/neutral/home')
    expect(config.taskAgents).toEqual({ default: { env: { ZDOTDIR: '/neutral/sample/zdot' } }, byClass })
    expect(unmapped.filter(path => path.startsWith('taskAgents'))).toEqual([])
  })

  it('refuses a class runner that does not fit, naming it', () => {
    expect(() => mapLegacyConfig({ ...legacy('sample'), taskAgents: { byClass: { code: [{ model: 'x', effort: 'loud' }] } } }, '/neutral/sample', '/neutral/home'))
      .toThrow(/taskAgents\.byClass\.code does not fit/)
  })
})
