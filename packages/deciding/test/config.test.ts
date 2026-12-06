import { describe, expect, it } from 'vitest'

import { CONFIG_VERSION, ConfigV1, MIGRATIONS, loadConfig } from '../src/config.js'

const v1 = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  version: 1,
  agent: { name: 'the-assistant', repo: '/Users/someone/projects/assistant' },
  zone: 'America/New_York',
  lanes: { midnight: { cron: '0 0 * * *', until: '08:00', concurrency: 3 } },
  budget: { windowCeilingPct: 85, dollarsPerAgentMinute: 0.08 },
  ...over,
})

describe('a v1 config', () => {
  it('refuses a separately configured pane name and points back to name', () => {
    const out = loadConfig(v1({ agent: { name: 'the-assistant', paneName: 'another-pane', repo: '/Users/someone/projects/assistant' } }))
    expect(out.kind).toBe('refused')
    expect(out.kind === 'refused' ? out.why : '').toContain('name')
  })

  it('loads', () => {
    expect(loadConfig(v1()).kind).toBe('loaded')
  })

  it('refuses instance names that leave no room for a distinct helper', () => {
    const out = loadConfig(v1({ agent: { name: 'a'.repeat(24), repo: '/Users/someone/projects/assistant' } }))
    expect(out.kind).toBe('refused')
    expect(out.kind === 'refused' ? out.why : '').toContain('name')
  })

  it('needs no migration', () => {
    const out = loadConfig(v1())
    expect(out.kind === 'loaded' ? out.migrated : null).toEqual([])
  })

  it('defaults its sources to none', () => {
    const out = loadConfig(v1())
    expect(out.kind === 'loaded' ? out.config.sources : null).toEqual([])
  })

  /**
   * M6 §2 — a config written before this field still loads and still means what
   * it meant, which is what makes it an addition rather than a version.
   */
  it('defaults the labels it supersedes to none', () => {
    const out = loadConfig(v1())
    expect(out.kind === 'loaded' ? out.config.supersedes : null).toEqual([])
  })

  it('keeps the labels an install said it retired', () => {
    const out = loadConfig(v1({ supersedes: ['dev.positronic.old.midnight'] }))
    expect(out.kind === 'loaded' ? out.config.supersedes : null).toEqual([
      'dev.positronic.old.midnight',
    ])
  })

  it('refuses a blank label, because nothing can be booted out by it', () => {
    expect(loadConfig(v1({ supersedes: [''] })).kind).toBe('refused')
  })

  /**
   * The claim closes herdr workspaces older than this. There is no off, so a
   * config that says nothing means the default rather than never.
   */
  it('closes herdr workspaces older than 48 hours when it says nothing', () => {
    const out = loadConfig(v1())
    expect(out.kind === 'loaded' ? out.config.herdr.closeWorkspacesOlderThanHours : null).toBe(
      48,
    )
    const empty = loadConfig(v1({ herdr: {} }))
    expect(
      empty.kind === 'loaded' ? empty.config.herdr.closeWorkspacesOlderThanHours : null,
    ).toBe(48)
  })

  it('keeps the limit an install chose, and refuses one that is not positive', () => {
    const out = loadConfig(v1({ herdr: { closeWorkspacesOlderThanHours: 24 } }))
    expect(out.kind === 'loaded' ? out.config.herdr.closeWorkspacesOlderThanHours : null).toBe(
      24,
    )
    expect(loadConfig(v1({ herdr: { closeWorkspacesOlderThanHours: 0 } })).kind).toBe('refused')
  })

  it('defaults its recovery table to the shipped one', () => {
    const out = loadConfig(v1())
    expect(out.kind === 'loaded' ? out.config.recovery : null).toEqual({})
  })

  it('defaults the prompt preamble to nothing rather than a rule it invented', () => {
    const out = loadConfig(v1())
    expect(out.kind === 'loaded' ? out.config.prompts.preamble : null).toBe('')
  })

  it('keeps a preamble the agent repo supplied', () => {
    const out = loadConfig(v1({ prompts: { preamble: 'enumerate through the proxy' } }))
    expect(out.kind === 'loaded' ? out.config.prompts.preamble : null).toBe(
      'enumerate through the proxy',
    )
  })

  it('accepts recipient-specific preambles while defaulting the assistant side empty', () => {
    const out = loadConfig(v1({ prompts: { preamble: { task: 'task rules' } } }))
    expect(out.kind === 'loaded' ? out.config.prompts.preamble : null).toEqual({
      task: 'task rules',
      assistant: '',
    })
  })
})

describe('recall indexing schedule', () => {
  it('defaults to daily at 18:00 and derives a label-specific minute later', () => {
    const out = loadConfig(v1({ recall: { memex: { root: '/tmp/index', claude: '/tmp/claude' } } }))
    expect(out.kind === 'loaded' ? out.config.recall?.memex.schedule : null).toEqual({ every: 'day', hour: 18 })
  })

  it('refuses a weekday on a daily schedule and hourly schedules with a clear error', () => {
    const daily = loadConfig(v1({ recall: { memex: { root: '/tmp/index', claude: '/tmp/claude', schedule: { every: 'day', hour: 18, weekday: 0 } } } }))
    expect(daily.kind).toBe('refused')
    const hourly = loadConfig(v1({ recall: { memex: { root: '/tmp/index', claude: '/tmp/claude', schedule: { every: 'hour', hour: 0 } } } }))
    expect(hourly.kind).toBe('refused')
    expect(hourly.kind === 'refused' ? hourly.why : '').toMatch(/hourly|every hour/i)
  })
})

describe('a v1 config', () => {
  it('takes a lane with no cutoff', () => {
    // M6-01 — `null` rather than the `23:59` the schema used to force.
    const out = loadConfig(
      v1({ lanes: { noon: { cron: '0 12 * * *', until: null, concurrency: 1 } } }),
    )
    expect(out.kind === 'loaded' ? out.config.lanes['noon']?.until : undefined).toBe(null)
  })

  it('still takes the HH:MM every config written before it carries', () => {
    const out = loadConfig(v1())
    expect(out.kind === 'loaded' ? out.config.lanes['midnight']?.until : undefined).toBe(
      '08:00',
    )
  })

  /**
   * M6-01 — the pair `refill: true, until: null` is a run that asks for work
   * forever. Both fields are settable on their own, so only the pair is wrong,
   * and it is caught in the second the config loads rather than at 4am.
   */
  it('refuses a lane that refills with no cutoff', () => {
    const out = loadConfig(
      v1({
        lanes: { midnight: { cron: '0 0 * * *', until: null, concurrency: 1, refill: true } },
      }),
    )
    expect(out.kind).toBe('refused')
    expect(out.kind === 'refused' ? out.why : '').toContain('needs a cutoff')
  })

  it('takes a lane that refills with a cutoff', () => {
    const out = loadConfig(
      v1({
        lanes: {
          midnight: { cron: '0 0 * * *', until: '08:00', concurrency: 1, refill: true },
        },
      }),
    )
    expect(out.kind === 'loaded' ? out.config.lanes['midnight']?.refill : null).toBe(true)
  })

  it('takes a lane with no cutoff that does not refill', () => {
    const out = loadConfig(
      v1({
        lanes: { noon: { cron: '0 12 * * *', until: null, concurrency: 1, refill: false } },
      }),
    )
    expect(out.kind === 'loaded' ? out.config.lanes['noon']?.until : undefined).toBe(null)
  })

  it('refuses a cutoff that is neither a time nor absent', () => {
    const out = loadConfig(
      v1({ lanes: { midnight: { cron: '0 0 * * *', until: 'whenever', concurrency: 1 } } }),
    )
    expect(out.kind).toBe('refused')
  })
})

describe('a v1 config', () => {
  /* ------------------------------------------------- a lane the core does not know -- */

  /**
   * **The ceiling this took out.** `lanes` was `z.record(NonEmpty, LaneConfig)`
   * — open, keyed by any name — and a `superRefine` closed it to the two names
   * `wakeFor` happened to hold. So the type said any lane and the validator
   * said two, and an install whose day is not this one's got two lanes with two
   * fixed names. Found 6 September at 10:07, trying to give a hand-started run
   * a 9pm cutoff: a lane's `until` is the only input to `deadlineFor` and it is
   * frozen into the seed at claim time, so the only way to run one lane on a
   * different cutoff is a second lane, and there could not be one.
   */
  it('takes a lane it has never heard of', () => {
    const out = loadConfig(
      v1({ lanes: { evening: { cron: '0 21 * * *', until: '23:00', concurrency: 1 } } }),
    )
    expect(out.kind === 'loaded' ? out.config.lanes['evening']?.until : undefined).toBe('23:00')
  })

  it('leaves that lane naming no wake, because the name is not the answer', () => {
    const out = loadConfig(
      v1({ lanes: { evening: { cron: '0 21 * * *', until: '23:00', concurrency: 1 } } }),
    )
    expect(out.kind === 'loaded' ? out.config.lanes['evening']?.wake : 'set').toBe(undefined)
  })

  /** The lane that wants the night's own prose under a name that is not `midnight`. */
  it('takes a lane that names the wake it wants', () => {
    const out = loadConfig(
      v1({
        lanes: {
          overnight: {
            cron: '0 0 * * *',
            until: '08:00',
            concurrency: 1,
            wake: 'midnight-wake',
          },
        },
      }),
    )
    expect(out.kind === 'loaded' ? out.config.lanes['overnight']?.wake : null).toBe(
      'midnight-wake',
    )
  })

  it('refuses a wake that is not one a lane may send', () => {
    const out = loadConfig(
      v1({
        lanes: {
          evening: { cron: '0 21 * * *', until: '23:00', concurrency: 1, wake: 'build-recap' },
        },
      }),
    )
    expect(out.kind).toBe('refused')
  })

  /**
   * A lane name is a directory under `queue/`, a segment of the run id and half
   * of a launchd label. None of those survive a slash, and `..` climbs out of
   * the repo.
   */
  it.each(['a/b', '..', 'two words', 'noon.1'])('refuses the lane name %o', (name) => {
    const out = loadConfig(
      v1({ lanes: { [name]: { cron: '0 21 * * *', until: null, concurrency: 1 } } }),
    )
    expect(out.kind).toBe('refused')
    expect(out.kind === 'refused' ? out.why : '').toContain('usable lane name')
  })

  it('takes hyphens and underscores, which a directory and a label both keep', () => {
    const out = loadConfig(
      v1({
        lanes: { late_evening: { cron: '0 21 * * *', until: null, concurrency: 1 } },
      }),
    )
    expect(out.kind).toBe('loaded')
  })
})

describe('a v1 config', () => {
  /* ------------------------------------------------------------ no lanes -- */

  /** An assistant that works only by day has no lane, and that is an install. */
  it('takes no lanes at all', () => {
    const out = loadConfig(v1({ lanes: {} }))
    expect(out.kind === 'loaded' ? out.config.lanes : null).toEqual({})
  })

  it('reads a config with no lanes key as one with no lanes', () => {
    const { lanes: _lanes, ...without } = v1()
    const out = loadConfig(without)
    expect(out.kind === 'loaded' ? out.config.lanes : null).toEqual({})
  })

  it('still refuses a lanes key that is there and wrong', () => {
    const out = loadConfig(v1({ lanes: 'midnight' }))
    expect(out.kind).toBe('refused')
  })

  it('takes a source', () => {
    const out = loadConfig(
      v1({ sources: [{ kind: 'path', id: 'assets', glob: 'assets/**/*.png' }] }),
    )
    expect(out.kind === 'loaded' ? out.config.sources : null).toHaveLength(1)
  })

  it('takes a recovery override without a pull request', () => {
    const out = loadConfig(v1({ recovery: { 'harness-unreachable': { kind: 'escalate' } } }))
    expect(out.kind === 'loaded' ? out.config.recovery['harness-unreachable'] : null).toEqual({
      kind: 'escalate',
    })
  })
})

describe('a config the schema refuses', () => {
  it('refuses a relative agent repo', () => {
    expect(loadConfig(v1({ agent: { name: 'a', repo: 'projects/a' } })).kind).toBe('refused')
  })

  it('refuses a cron expression with the wrong number of fields', () => {
    const bad = v1({ lanes: { midnight: { cron: '0 0 *', until: '08:00', concurrency: 1 } } })
    expect(loadConfig(bad).kind).toBe('refused')
  })

  it('refuses a deadline that is not a clock time', () => {
    const bad = v1({ lanes: { midnight: { cron: '0 0 * * *', until: '8am', concurrency: 1 } } })
    expect(loadConfig(bad).kind).toBe('refused')
  })

  it('refuses a ceiling past a hundred', () => {
    expect(
      loadConfig(v1({ budget: { windowCeilingPct: 101, dollarsPerAgentMinute: 1 } })).kind,
    ).toBe('refused')
  })

  it('refuses a concurrency of zero', () => {
    const bad = v1({
      lanes: { midnight: { cron: '0 0 * * *', until: '08:00', concurrency: 0 } },
    })
    expect(loadConfig(bad).kind).toBe('refused')
  })

  it('says what did not match', () => {
    const out = loadConfig(v1({ agent: { name: 'a', repo: 'projects/a' } }))
    expect(out.kind === 'refused' ? out.why : '').toContain('does not match the schema')
  })

  it('refuses something that is not an object', () => {
    expect(loadConfig([1, 2, 3]).kind).toBe('refused')
  })

  it('refuses null', () => {
    expect(loadConfig(null).kind).toBe('refused')
  })
})

describe('a v0 config, written before there was a version', () => {
  const v0 = (): Record<string, unknown> => {
    const { version: _version, ...rest } = v1()
    return rest
  }

  it('migrates forward', () => {
    expect(loadConfig(v0()).kind).toBe('loaded')
  })

  it('says which step it took', () => {
    const out = loadConfig(v0())
    expect(out.kind === 'loaded' ? out.migrated : null).toEqual([
      '0 → 1: stamp the version a config written before versioning did not carry',
    ])
  })

  it('arrives stamped with the current version', () => {
    const out = loadConfig(v0())
    expect(out.kind === 'loaded' ? out.config.version : null).toBe(CONFIG_VERSION)
  })
})

describe('a config from a version this build does not know', () => {
  it('refuses rather than parsing it half-way', () => {
    expect(loadConfig(v1({ version: 99 })).kind).toBe('refused')
  })

  it('says what it found and what it understands', () => {
    const out = loadConfig(v1({ version: 99 }))
    expect(out.kind === 'refused' ? out.why : '').toContain('version 99')
  })

  it('says to upgrade the core', () => {
    const out = loadConfig(v1({ version: 99 }))
    expect(out.kind === 'refused' ? out.why : '').toContain('Upgrade the core')
  })
})

describe('the migration chain', () => {
  it('starts where an unversioned config sits', () => {
    expect(MIGRATIONS[0]?.from).toBe(0)
  })

  it('has no gap', () => {
    const gaps = MIGRATIONS.filter((m, i) => i > 0 && MIGRATIONS[i - 1]?.to !== m.from)
    expect(gaps).toEqual([])
  })

  it('ends at the version this build understands', () => {
    expect(MIGRATIONS[MIGRATIONS.length - 1]?.to).toBe(CONFIG_VERSION)
  })
})

describe('the schema is data the shell can render an editor from', () => {
  it('exposes its shape', () => {
    expect(Object.keys(ConfigV1.shape).sort()).toEqual([
      'agent',
      'arms',
      'budget',
      'harness',
      'helper',
      'herdr',
      'lanes',
      'merge',
      'pools',
      'prompts',
      'recall',
      'recovery',
      'reviewTiers',
      'sources',
      'supersedes',
      'supervision',
      'taskAgents',
      'tuning',
      'ui',
      'version',
      'workspaceLock',
      'zone',
    ])
  })
})

describe('mechanical helper configuration', () => {
  it('supplies both defaults to a config written before helpers were configurable', () => {
    expect(ConfigV1.shape.helper.parse(undefined)).toEqual({
      model: 'claude-sonnet-5-5',
      contextWindow: '200k',
    })
  })
  it('refuses a misspelled helper key or unsupported window', () => {
    expect(ConfigV1.shape.helper.safeParse({ context: '200k' }).success).toBe(false)
    expect(ConfigV1.shape.helper.safeParse({ contextWindow: '300k' }).success).toBe(false)
  })
})

/**
 * The 26 September stack review: `decide` meters the Claude window only for a
 * pool named `claude`. That coupling is kept, and a config that would miss it
 * says so at load rather than running a Claude pool unmetered.
 */
describe('a pools table with no pool named claude', () => {
  const warningsOf = (over: Record<string, unknown>): readonly string[] | null => {
    const out = loadConfig(v1(over))
    return out.kind === 'loaded' ? out.warnings : null
  }

  it('loads, with a warning that names the coupling', () => {
    const warnings = warningsOf({ pools: { anthropic: { concurrency: 2 } } })
    expect(warnings).toHaveLength(1)
    expect(warnings?.[0]).toContain('"claude"')
    expect(warnings?.[0]).toContain('unmetered')
  })

  it('warns of nothing when a pool is named claude', () => {
    expect(
      warningsOf({ pools: { claude: { concurrency: 2 }, gateway: { concurrency: 1 } } }),
    ).toEqual([])
  })

  it('warns of nothing when there is no pools table, because every link is then its runner', () => {
    expect(warningsOf({})).toEqual([])
  })
})

describe('supervision config', () => {
  it('parses supervision.fable.enabled and never enables Fable by default', () => {
    const off = loadConfig(v1())
    expect(off.kind === 'loaded' ? off.config.supervision.fable.enabled : null).toBe(false)
    const empty = loadConfig(v1({ supervision: {} }))
    expect(empty.kind === 'loaded' ? empty.config.supervision.fable.enabled : null).toBe(false)
    const on = loadConfig(v1({ supervision: { fable: { enabled: true } } }))
    expect(on.kind === 'loaded' ? on.config.supervision.fable.enabled : null).toBe(true)
    expect(loadConfig(v1({ supervision: { fable: { enabled: 'yes' } } })).kind).toBe('refused')
    expect(loadConfig(v1({ supervision: { fable: { enabled: true, extra: 1 } } })).kind).toBe('refused')
  })
})
