import { symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { installFixture } from './install-fixture.js'
import { init } from '../src/install.js'
import { readConfig, questions } from '../src/install-config.js'
import { validateConfig } from '../src/config-validation.js'
import { startChat } from '../src/chat.js'

test('invalid scopes, scheduler names and duplicate starts refuse before side effects', async () => {
  const answers = ['nova', '/tmp/instance', 'codex', '', '']
  const config = await questions(async () => answers.shift()!, '/tmp/home')
  expect(() => validateConfig({ ...config, scope: {} })).toThrow('scope.repos')
  expect(() => validateConfig({ ...config, lanes: [{ name: '../escape', at: '23:00', on: true }] })).toThrow('lanes entry')
  expect(() => validateConfig({ ...config, lanes: [{ name: 'night', at: '99:00', on: true }] })).toThrow('lanes entry')
  expect(() => validateConfig({ ...config, lanes: [{ name: 'night', at: '23:00', on: true }, { name: 'other', at: '23:00', on: true }] })).toThrow('unique lane')
  expect(() => validateConfig({ ...config, paneName: 'separate-pane' })).toThrow('name')
})

test('integration budgets require a known billing kind and usable period/reset boundaries', async () => {
  const answers = ['nova', '/tmp/instance', 'codex', '', '']
  const config = await questions(async () => answers.shift()!, '/tmp/home')
  const lane = {
    name: 'day-job',
    harness: 'codex' as const,
    modelFamilies: [],
    budget: {
      billingKind: 'prepaid' as const,
      amount: 100,
      unit: 'USD',
      period: { startsAt: 0, endsAt: 10 },
      resetRule: { previousResetAt: 0, nextResetAt: 10 },
      maxReadingAgeMs: 5,
      readings: [{ at: 5, amount: 20, unit: 'USD', source: 'measured' }],
    },
  }
  expect(validateConfig({ ...config, integrations: [lane] })).toMatchObject({ integrations: [lane] })
  expect(() => validateConfig({ ...config, integrations: [{ ...lane, budget: { ...lane.budget, period: { startsAt: 10, endsAt: 0 } } }] })).toThrow('budget period')
  expect(() => validateConfig({ ...config, integrations: [{ ...lane, budget: { ...lane.budget, resetRule: { previousResetAt: 8, nextResetAt: 8 } } }] })).toThrow('budget resetRule')
  expect(() => validateConfig({ ...config, integrations: [{ ...lane, budget: { ...lane.budget, maxReadingAgeMs: undefined } }] })).toThrow('budget.maxReadingAgeMs')
  expect(() => validateConfig({ ...config, integrations: [{ ...lane, budget: { ...lane.budget, maxReadingAgeMs: 0 } }] })).toThrow('budget.maxReadingAgeMs')
  expect(() => validateConfig({ ...config, integrations: [{ ...lane, budget: { ...lane.budget, readings: [{ at: 5, amount: 20, unit: 'USD' }] } }] })).toThrow('budget readings')
})

test('a Claude pane or task link refuses an effort Claude does not have, and names its key', async () => {
  const answers = ['nova', '/tmp/instance', 'codex', '', '']
  const config = await questions(async () => answers.shift()!, '/tmp/home')
  const claude = { kind: 'claude', model: 'claude-opus-5-6', effort: 'persistent' }
  const codex = { kind: 'codex', model: 'gpt-6.3-astra', effort: 'persistent' }

  expect(() => validateConfig({ ...config, run: { model: 'claude-opus-5-6', effort: 'persistent' } })).toThrow('Invalid run.effort')
  expect(() => validateConfig({ ...config, taskAgents: { default: claude, byClass: {} } })).toThrow('Invalid taskAgents.default.effort')
  // A link that names no runner starts on Claude.
  expect(() => validateConfig({ ...config, taskAgents: { default: { effort: 'persistent' }, byClass: {} } })).toThrow('Invalid taskAgents.default.effort')
  expect(() => validateConfig({ ...config, taskAgents: { default: codex, byClass: { review: [codex, claude] } } })).toThrow('Invalid taskAgents.byClass.review.effort')

  const review = { kind: 'claude', model: 'claude-opus-5-6', pool: 'claude' }
  for (const entry of [review, [codex, review]]) {
    expect(() => validateConfig({ ...config, taskAgents: { default: codex, byClass: { review: entry } } }))
      .toThrow('Invalid taskAgents.byClass.review.effort')
  }
  expect(validateConfig({ ...config, taskAgents: { default: codex, byClass: { review: { ...review, effort: 'high' } } } }))
    .toMatchObject({ taskAgents: { byClass: { review: { effort: 'high' } } } })

  expect(validateConfig({ ...config, run: { model: 'claude-opus-5-6', effort: 'max' }, taskAgents: { default: codex, byClass: { review: { effort: 'ultra' } } } }))
    .toMatchObject({ run: { effort: 'max' }, taskAgents: { default: codex } })
})

test('a lane end line must name a pool that can end a run, and a weekly lane takes none', async () => {
  const answers = ['nova', '/tmp/instance', 'codex', '', '']
  const config = await questions(async () => answers.shift()!, '/tmp/home')
  const pools = {
    paid: { concurrency: 1, budget: { shape: 'window' as const, ceilingPct: 90, reader: { command: ['read-usage'] } } },
    child: { concurrency: 1, budget: { shape: 'seat' as const }, parent: 'paid' },
    seat: { concurrency: 1, budget: { shape: 'seat' as const } },
  }
  const withLane = (lane: object) => validateConfig({ ...config, pools: { ...config.pools, ...pools }, lanes: [{ name: 'night', at: '23:00', on: true, ...lane }] })
  expect(withLane({ endsWith: 'paid' }).lanes).toMatchObject([{ endsWith: 'paid' }])
  expect(withLane({ endsWith: 'child' }).lanes).toMatchObject([{ endsWith: 'child' }])
  expect(() => withLane({ endsWith: 'seat' })).toThrow('lanes.night.endsWith')
  expect(() => withLane({ endsWith: 'missing' })).toThrow('lanes.night.endsWith')
  const weekly = { weekly: { template: '/schedule.json', queue: '/queue.json' } }
  expect(withLane(weekly).lanes).toMatchObject([weekly])
  expect(() => withLane({ ...weekly, endsWith: 'paid' })).toThrow('lanes.night.endsWith')
})

test('config symlinks cannot import another instance, and a named chat in another folder refuses', async () => {
  const fixture = await installFixture()
  try {
    await init([], fixture.ask(), fixture.home, fixture.run, fixture.pkg, '24.0.0', {})
    const config = await readConfig(fixture.folder)
    await expect(startChat(config, (_program, args) => args.includes('list') && args.includes('agent') ? JSON.stringify({ result: { agents: [{ name: 'nova', agent: 'codex', cwd: fixture.home, interactive_ready: true }] } }) : '{}')).rejects.toThrow('different harness or folder')
    const path = join(fixture.folder, 'positronic.config.json')
    const outside = join(fixture.home, 'foreign.json')
    await writeFile(outside, JSON.stringify(config))
    const { rm } = await import('node:fs/promises')
    await rm(path)
    await symlink(outside, path)
    await expect(readConfig(fixture.folder)).rejects.toThrow('outside scope.metadata')
  } finally { await fixture.close() }
})

test('supervision.fable.enabled is optional, boolean-only and absent means Fable stays off', async () => {
  const answers = ['nova', '/tmp/instance', 'codex', '', '']
  const config = await questions(async () => answers.shift()!, '/tmp/home')
  expect(validateConfig(config).supervision).toBeUndefined()
  expect(validateConfig({ ...config, supervision: { fable: { enabled: true } } }).supervision).toEqual({ fable: { enabled: true } })
  expect(() => validateConfig({ ...config, supervision: {} }).supervision).not.toThrow()
  expect(() => validateConfig({ ...config, supervision: { fable: { enabled: 'yes' } } })).toThrow('supervision')
  expect(() => validateConfig({ ...config, supervision: { fable: { enabled: true, extra: 1 } } })).toThrow('supervision')
})

test('refuses a taskAgents link that names a role and no model, as the daemon reads config', async () => {
  // the instance config declares no arms and nothing resolves a role, so a role link
  // would start on taskAgents.default's model, or on none. readConfig, which the daemon boots through, refuses it.
  const answers = ['nova', '/tmp/instance', 'codex', '', '']
  const config = await questions(async () => answers.shift()!, '/tmp/home')
  const taskAgents = (byClass: unknown, fallback: unknown = { kind: 'claude', model: 'claude-opus-5-5' }) => ({ ...config, taskAgents: { default: fallback, byClass } })
  expect(() => validateConfig(taskAgents({ code: { kind: 'claude', role: 'reviewer' } })))
    .toThrow('Invalid taskAgents.byClass.code.role "reviewer" names no model, and nothing resolves a role to a model at start; fix: edit positronic.config.json')
  expect(() => validateConfig(taskAgents({ code: [{ kind: 'claude', model: 'claude-sonnet-5-5' }, { kind: 'claude', role: 'reviewer' }] })))
    .toThrow('Invalid taskAgents.byClass.code[1].role "reviewer" names no model')
  expect(() => validateConfig(taskAgents({}, { kind: 'claude', role: 'reviewer' })))
    .toThrow('Invalid taskAgents.default.role "reviewer" names no model')
  expect(validateConfig(taskAgents({ code: { kind: 'claude', model: 'claude-sonnet-5-5' } })).taskAgents)
    .toEqual({ default: { kind: 'claude', model: 'claude-opus-5-5' }, byClass: { code: { kind: 'claude', model: 'claude-sonnet-5-5' } } })
})
