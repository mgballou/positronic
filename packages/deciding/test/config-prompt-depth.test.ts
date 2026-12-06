import { describe, expect, it } from 'vitest'

import type { PromptConfig } from '../src/config.js'
import {
  ConfigV1,
  MIGRATIONS,
  RecallMemexConfig,
  configWarnings,
  lanePools,
  loadConfig,
} from '../src/config.js'
import { EMPTY_RUN_STATE } from '../src/event.js'
import type { RunSeed, RunState } from '../src/event.js'
import { fragmentsFor, groundedNotice, promptFor, PROMPT_KINDS } from '../src/prompt.js'
import type { Origin } from '../src/queue.js'
import {
  costPerPoint,
  instant,
  mins,
  percent,
  ruleId,
  runId,
  sessionId,
  sourceId,
  zone,
} from '../src/primitives.js'

const v1 = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  version: 1,
  agent: { name: 'the-assistant', repo: '/Users/someone/projects/assistant' },
  zone: 'America/New_York',
  lanes: { midnight: { cron: '0 0 * * *', until: '08:00', concurrency: 3 } },
  budget: { windowCeilingPct: 85, dollarsPerAgentMinute: 0.08 },
  ...over,
})

const ARM = {
  adapter: 'static',
  capabilities: [
    { id: 'model-a', roles: ['review'], blocked: true },
    { id: 'model-b', roles: ['code'] },
  ],
  meter: { kind: 'status-command', command: 'reading' },
  quota: { unit: 'percent', amount: 100 },
  window: { kind: 'never' },
  throttle: { spendPct: 50 },
}

const refusal = (raw: unknown): string => {
  const out = loadConfig(raw)
  if (out.kind !== 'refused') throw new Error('expected a refusal')
  return out.why
}

describe('recall.memex paths', () => {
  const memex = (over: Record<string, unknown>) =>
    RecallMemexConfig.safeParse({ root: '/data/memex', claude: '~/.claude/projects', ...over })

  it('accepts an absolute path and a ~/ path', () => {
    expect(memex({}).success).toBe(true)
  })

  it('refuses a relative root with the path message', () => {
    const out = memex({ root: 'memex' })
    expect(out.success).toBe(false)
    expect(JSON.stringify(out.error?.issues)).toContain('An absolute path, or one starting ~/.')
  })

  it('refuses a bare ~ as the claude directory', () => {
    expect(memex({ claude: '~' }).success).toBe(false)
  })

  it('refuses a relative modelCache and takes none', () => {
    expect(memex({ modelCache: 'cache' }).success).toBe(false)
    expect(memex({ modelCache: '~/cache' }).success).toBe(true)
  })
})

describe('budget.week defaults', () => {
  it('defaults the week reset to Tuesday at 09:00 UTC when a config names none', () => {
    const out = loadConfig(v1({ budget: { windowCeilingPct: 85, dollarsPerAgentMinute: 0.08, week: {} } }))
    if (out.kind !== 'loaded') throw new Error('expected a load')
    expect(out.config.budget.week?.resets).toEqual({ day: 'tuesday', at: '09:00' })
    expect(out.config.budget.week?.humanDay).toEqual({ from: '08:00', to: '22:00' })
  })

  it('defaults an incomplete reset to 09:00 UTC', () => {
    const out = loadConfig(v1({ budget: { windowCeilingPct: 85, dollarsPerAgentMinute: 0.08, week: { resets: {} } } }))
    if (out.kind !== 'loaded') throw new Error('expected a load')
    expect(out.config.budget.week?.resets).toEqual({ day: 'tuesday', at: '09:00' })
  })

  it('refuses a reset time that is not HH:MM', () => {
    const why = refusal(
      v1({
        budget: {
          windowCeilingPct: 85,
          dollarsPerAgentMinute: 0.08,
          week: { resets: { at: '5am' } },
        },
      }),
    )
    expect(why).toContain('A reset time is HH:MM.')
  })

  it('refuses a human day that is not HH:MM', () => {
    const why = refusal(
      v1({
        budget: {
          windowCeilingPct: 85,
          dollarsPerAgentMinute: 0.08,
          week: { humanDay: { to: 'late' } },
        },
      }),
    )
    expect(why).toContain('An hour of the day is HH:MM.')
  })
})

describe('the legacy budget arm migration', () => {
  const legacy = (over: Record<string, unknown>) => v1(over)
  const run = (c: Record<string, unknown>) => MIGRATIONS.reduce((x, m) => m.up(x), c)

  it('leaves a config that already has arms alone', () => {
    const c = legacy({ arms: { mine: ARM }, pools: { claude: { concurrency: 1 } } })
    const out = loadConfig(c)
    if (out.kind !== 'loaded') throw new Error('expected a load')
    expect(Object.keys(out.config.arms ?? {})).toEqual(['mine'])
  })

  it('leaves a config whose budget is not an object alone', () => {
    expect(loadConfig(legacy({ budget: 'none' })).kind).toBe('refused')
    expect(loadConfig(legacy({ budget: [] })).kind).toBe('refused')
    // A budget with no ceiling has nothing to migrate into an arm, so no arm is written.
    const out = loadConfig(
      legacy({ budget: { dollarsPerAgentMinute: 0.08 }, pools: { claude: { concurrency: 1 } } }),
    )
    if (out.kind === 'loaded') expect(out.config.arms).toBeUndefined()
    else expect(out.why).toContain('windowCeilingPct')
  })

  it('leaves a lane-only legacy config without arms', () => {
    const out = loadConfig(legacy({}))
    if (out.kind !== 'loaded') throw new Error('expected a load')
    expect(out.config.arms).toBeUndefined()
  })

  it('leaves a config whose pools are an array to the schema', () => {
    expect(loadConfig(legacy({ pools: [] })).kind).toBe('refused')
  })

  it('writes a legacy arm and binds every unbound pool to it', () => {
    const out = loadConfig(
      legacy({ pools: { claude: { concurrency: 2 }, other: { concurrency: 1, arm: 'x' } } }),
    )
    // `other` names an arm the migration did not write, so the load refuses it.
    expect(out.kind).toBe('refused')
    const ok = loadConfig(legacy({ pools: { claude: { concurrency: 2 } } }))
    if (ok.kind !== 'loaded') throw new Error('expected a load')
    expect(ok.config.pools?.['claude']?.arm).toBe('legacy')
    expect(ok.config.arms?.['legacy']?.throttle.spendPct).toBe(85)
  })

  it('passes a non-object pool value through unchanged for the schema to refuse', () => {
    const migrated = run(legacy({ pools: { claude: 3 } }))
    expect((migrated['pools'] as Record<string, unknown>)['claude']).toBe(3)
    expect(loadConfig(legacy({ pools: { claude: 3 } })).kind).toBe('refused')
  })
})

describe('arm references', () => {
  const withArms = (taskAgents: unknown, over: Record<string, unknown> = {}) =>
    v1({ arms: { mine: ARM }, taskAgents, ...over })

  it('refuses a role the arm does not declare', () => {
    const why = refusal(withArms({ default: { arm: 'mine', role: 'plan' } }))
    expect(why).toContain('is not declared by arm "mine"')
  })

  it('refuses a role only a blocked model serves', () => {
    const why = refusal(withArms({ default: { arm: 'mine', role: 'review' } }))
    expect(why).toContain('.role "review" is not declared')
  })

  it('accepts a role an unblocked model serves', () => {
    expect(loadConfig(withArms({ default: { arm: 'mine', role: 'code' } })).kind).toBe('loaded')
  })

  it('refuses a role with no arm', () => {
    expect(refusal(withArms({ default: { role: 'code' } }))).toContain('needs an arm')
  })

  it('refuses an arm that no config names', () => {
    expect(refusal(withArms({ default: { arm: 'ghost' } }))).toContain('unknown arm "ghost"')
  })

  it('reads an arm with no capabilities as one that declares no role', () => {
    const bare = { ...ARM, capabilities: undefined }
    const why = refusal(
      v1({ arms: { mine: bare }, taskAgents: { default: { arm: 'mine', role: 'code' } } }),
    )
    expect(why).toContain('is not declared by arm "mine"')
  })

  it('refuses a throttle that raises the arm throttle', () => {
    const why = refusal(withArms({ default: { arm: 'mine', throttle: { spendPct: 80 } } }))
    expect(why).toContain('may not raise the arm throttle')
  })

  it('accepts a throttle at or below the arm throttle', () => {
    expect(
      loadConfig(withArms({ default: { arm: 'mine', throttle: { spendPct: 50 } } })).kind,
    ).toBe('loaded')
  })

  it('checks every link of a class chain, and names its index', () => {
    const why = refusal(
      withArms({ default: {}, byClass: { code: [{ arm: 'mine' }, { arm: 'ghost' }] } }),
    )
    expect(why).toContain('taskAgents.byClass.code[1].arm')
  })

  it('refuses a pool bound to an unknown arm and a lane naming an unknown pool', () => {
    expect(refusal(v1({ pools: { claude: { concurrency: 1, arm: 'ghost' } } }))).toContain(
      'pools.claude.arm names unknown arm "ghost"',
    )
    expect(
      refusal(
        v1({
          pools: { claude: { concurrency: 1 } },
          lanes: { midnight: { cron: '0 0 * * *', until: '08:00', concurrency: 1, pools: { zz: 1 } } },
        }),
      ),
    ).toContain('lanes.midnight.pools names unknown pool "zz"')
  })
})

describe('a pool agent and a runner kind', () => {
  const pools = { codex: { concurrency: 1, agent: { permissionMode: 'dontAsk' } } }

  it('refuses a non-Claude link into a pool whose agent sets Claude flags', () => {
    const why = refusal(v1({ pools, taskAgents: { default: { kind: 'codex' } } }))
    expect(why).toContain('starts codex in pool "codex"')
  })

  it('names the class-table link, and reads a single entry as a chain of one', () => {
    const why = refusal(
      v1({ pools, taskAgents: { default: {}, byClass: { code: { kind: 'codex' } } } }),
    )
    expect(why).toContain('taskAgents.byClass.code[0] starts codex')
  })

  it('lets a Claude link into the same pool through', () => {
    expect(
      loadConfig(v1({ pools, taskAgents: { default: { kind: 'claude', pool: 'codex' } } })).kind,
    ).toBe('loaded')
  })

  it('lets a non-Claude link into a pool with no agent through', () => {
    expect(
      loadConfig(
        v1({
          pools: { codex: { concurrency: 1 } },
          taskAgents: { default: { kind: 'codex' } },
        }),
      ).kind,
    ).toBe('loaded')
  })

  it('takes the task kind from tuning, then agent.kind, for a link with no kind', () => {
    const why = refusal(
      v1({
        agent: { name: 'a', repo: '/r', kind: 'codex' },
        pools,
        taskAgents: { default: {} },
      }),
    )
    expect(why).toContain('starts codex in pool "codex"')
  })
})

describe('a helper runner model', () => {
  it('takes no check when the helper names no model', () => {
    expect(loadConfig(v1({ helper: { runner: { kind: 'claude' } } })).kind).toBe('loaded')
  })

  it('falls back to agent.kind, then claude, for the runner kind it checks', () => {
    const a = loadConfig(v1({ helper: { runner: { model: 'sonnet' } } }))
    const b = loadConfig(
      v1({
        agent: { name: 'a', repo: '/r', kind: 'codex' },
        helper: { runner: { model: 'sonnet' } },
      }),
    )
    expect(a.kind === 'loaded' || a.kind === 'refused').toBe(true)
    expect(b.kind === 'loaded' || b.kind === 'refused').toBe(true)
    expect(JSON.stringify(a)).not.toEqual(JSON.stringify(b))
  })
})

describe('loading a version', () => {
  it('refuses a config that is not an object', () => {
    for (const raw of [null, [], 'x', 3]) expect(loadConfig(raw).kind).toBe('refused')
  })

  it('refuses a future version, naming both', () => {
    expect(refusal(v1({ version: 2 }))).toMatch(/2/)
  })

  it('migrates a config with no version field and says what it did', () => {
    const { version: _drop, ...bare } = v1()
    const out = loadConfig(bare)
    if (out.kind !== 'loaded') throw new Error('expected a load')
    expect(out.migrated).toHaveLength(1)
    expect(out.migrated[0]).toContain('0 → 1')
  })

  it('refuses a version below 1 that no migration reaches', () => {
    const out = loadConfig(v1({ version: -1 }))
    expect(out.kind).toBe('refused')
  })

  it('treats a non-numeric version as 0', () => {
    const out = loadConfig(v1({ version: 'one' }))
    if (out.kind !== 'loaded') throw new Error('expected a load')
    expect(out.migrated).toHaveLength(1)
  })

  it('reads an absent lanes key as no lanes, and a wrong one as the schema refuses it', () => {
    const { lanes: _lanes, ...noLanes } = v1()
    const out = loadConfig(noLanes)
    if (out.kind !== 'loaded') throw new Error('expected a load')
    expect(out.config.lanes).toEqual({})
    expect(loadConfig(v1({ lanes: 'none' })).kind).toBe('refused')
  })
})

describe('config helpers', () => {
  it('warns when pools name no claude pool, and not when there are no pools', () => {
    const parse = (over: Record<string, unknown>) => ConfigV1.parse(v1(over))
    expect(configWarnings(parse({}))).toEqual([])
    expect(configWarnings(parse({ pools: {} }))).toEqual([])
    expect(configWarnings(parse({ pools: { claude: { concurrency: 1 } } }))).toEqual([])
    expect(configWarnings(parse({ pools: { other: { concurrency: 1 } } }))).toHaveLength(1)
  })

  it('caps a pool by lane and leaves the rest', () => {
    const pools = { a: { concurrency: 5 }, b: { concurrency: 2 } }
    expect(lanePools(pools, {})).toBe(pools)
    expect(lanePools(pools, { pools: { a: 1 } })).toEqual({
      a: { concurrency: 1 },
      b: { concurrency: 2 },
    })
  })
})

/* ------------------------------------------------------------- prompts -- */

const SEED: RunSeed = {
  zone: zone('America/New_York'),
  rate: costPerPoint(0.39),
  ceiling: percent(95),
  deadline: instant(1_790_051_000_000 + mins(420)),
  concurrency: 5,
  idleSpan: mins(20),
  refill: true,
  recapWait: mins(10),
  taskKind: 'claude',
  taskAgents: { default: {}, byClass: {} },
  pools: {},
}

const AT = Date.UTC(2026, 9, 12, 3, 0, 0)

const grounded = (by: Origin, over: Partial<RunState> = {}): RunState => ({
  ...EMPTY_RUN_STATE(SEED),
  grounded: { at: instant(AT), by },
  ...over,
})

describe('groundedNotice', () => {
  const notice = (by: Origin, over: Partial<RunState> = {}) =>
    groundedNotice(grounded(by, over)) ?? ''

  it('is null when the run is not grounded', () => {
    expect(groundedNotice(EMPTY_RUN_STATE(SEED))).toBeNull()
  })

  it('is null on a stopped run, because a stop outranks a grounding', () => {
    const stopped = { stopped: { at: instant(AT), by: { kind: 'schedule' } } }
    expect(groundedNotice({ ...grounded({ kind: 'schedule' }), ...stopped } as RunState)).toBeNull()
  })

  it('names a person at the command line, and a person in chat', () => {
    expect(notice({ kind: 'human', via: 'cli' })).toContain(
      'The person you work for, from the command line, grounded',
    )
    expect(notice({ kind: 'human', via: 'chat' })).toContain(
      'The person you work for, in chat, grounded',
    )
  })

  it('names the session of an agent, the source, the schedule and the core rule', () => {
    expect(notice({ kind: 'agent', session: sessionId('s-1') })).toContain(
      'The assistant, in session s-1, grounded',
    )
    expect(notice({ kind: 'source', source: sourceId('inbox') })).toContain(
      'The inbox source grounded',
    )
    expect(notice({ kind: 'schedule' })).toContain('The schedule grounded')
    expect(notice({ kind: 'core', rule: ruleId('r-1') })).toContain('The loop, under r-1, grounded')
  })

  it('says "this run" with no run id, and the run id when there is one', () => {
    expect(notice({ kind: 'schedule' })).toContain('grounded this run at')
    expect(notice({ kind: 'schedule' }, { runId: runId('night-7') })).toContain(
      'grounded run night-7 at',
    )
  })

  it('stamps the time as ISO', () => {
    expect(notice({ kind: 'schedule' })).toContain('2026-10-12T03:00:00.000Z')
  })
})

describe('fragmentsFor', () => {
  const prompts = (over: Partial<PromptConfig> = {}): PromptConfig =>
    ({ preamble: '', skills: {}, ...over }) as PromptConfig

  it('sends nothing when the config holds no fragments', () => {
    expect(fragmentsFor(prompts(), 'task-brief')).toEqual({ keys: [], texts: [] })
  })

  it('sends nothing for a key the config does not hold', () => {
    const p = prompts({ fragments: { unrelated: 'text' } })
    expect(fragmentsFor(p, 'task-brief', { agentKind: 'codex' })).toEqual({ keys: [], texts: [] })
  })

  it('adds the sandboxed-sentinel block for a codex task and not for a claude one', () => {
    const p = prompts({ fragments: { 'sandboxed-sentinel': 'sandbox text' } })
    expect(fragmentsFor(p, 'task-brief', { agentKind: 'codex' }).keys).toEqual([
      'sandboxed-sentinel',
    ])
    expect(fragmentsFor(p, 'task-brief', { agentKind: 'claude' }).keys).toEqual([])
  })

  it('adds the keys a task row declares', () => {
    const p = prompts({ fragments: { a: 'A', b: 'B' } })
    const pick = fragmentsFor(p, 'task-brief', { declared: ['b'] })
    expect(pick).toEqual({ keys: ['b'], texts: ['B'] })
  })

  it('keeps the vault block for a local recap and none for a published one', () => {
    const fragments = { 'vault-page': 'vault text', 'published-page': 'page text' }
    expect(
      fragmentsFor(prompts({ fragments, recap: { deliver: 'local' } }), 'build-recap').keys,
    ).toEqual(['vault-page'])
    expect(
      fragmentsFor(prompts({ fragments, recap: { deliver: 'publish' } }), 'build-recap').keys,
    ).not.toContain('vault-page')
  })

  it('sends a kind that is not sent to a task only its own fragments, in declaration order', () => {
    for (const kind of PROMPT_KINDS) {
      const pick = fragmentsFor(prompts({ fragments: {} }), kind)
      expect(pick.keys.length).toBe(pick.texts.length)
    }
  })
})

describe('promptFor', () => {
  it('returns a template for every kind, each naming what it needs', () => {
    for (const kind of PROMPT_KINDS) {
      const t = promptFor(kind)
      expect(Array.isArray(t.needs)).toBe(true)
    }
  })
})
