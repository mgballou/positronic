import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, test } from 'vitest'
import { instant, spentShare } from '@positronic/deciding'
import type { PoolBudgetReading } from '@positronic/deciding'

import { renderBudgets } from '../src/budgets.js'
import { writeConfig } from '../src/install-config.js'
import type { InstallConfig } from '../src/install-config.js'
import type { PoolSnapshot } from '../src/budgets.js'

const day = 86_400_000

const config: InstallConfig = {
  name: 'nova',
  folder: '/tmp/nova',
  session: 'nova',
  chat: { harness: 'codex' },
  tasks: { harnesses: ['codex'] },
  lanes: [],
  recall: false,
  seeds: { rate: 1, ceiling: 1 },
  roots: {
    claude: '/tmp/claude',
    cursor: '/tmp/cursor',
    copilot: '/tmp/copilot',
    codex: '/tmp/codex',
    pi: '/tmp/pi',
    agy: '/tmp/agy',
    opencode: '/tmp/opencode',
  },
  scope: { repos: ['/tmp/nova'], recall: '/tmp/nova/recall', vault: '/tmp/nova/vault' },
  integrations: [
    {
      name: 'day-job',
      harness: 'codex',
      modelFamilies: [],
      budget: {
        billingKind: 'prepaid',
        amount: 100,
        unit: 'USD',
        period: { startsAt: 0, endsAt: 30 * day },
        resetRule: { previousResetAt: 0, nextResetAt: 30 * day },
        maxReadingAgeMs: day,
        readings: [{ at: 15 * day, amount: 20, unit: 'USD', source: 'measured' as const }],
      },
    },
  ],
}

/** The base config with its one reading taken at `now`, half way through its period. */
const atNow = (now: number): InstallConfig => ({
  ...config,
  integrations: config.integrations?.map((lane) => {
    if (lane.budget === undefined) return lane
    return {
      ...lane,
      budget: {
        ...lane.budget,
        period: { startsAt: now - 1_000 * minute, endsAt: now + 1_000 * minute },
        resetRule: { previousResetAt: now - 1_000 * minute, nextResetAt: now + 1_000 * minute },
        readings: [{ at: now, amount: 20, unit: 'USD', source: 'measured' as const }],
      },
    }
  }) ?? [],
})

test('shows each configured lane budget and its yes/no/maybe forecast without prompting', () => {
  expect(renderBudgets(config, 15 * day)).toContain('day-job  $20.00 of $100.00  15 of 30 days, resets 1970-01-31 00:00 UTC  yes')
})

test('shows the place in the period and its reset beside the part and the whole', () => {
  expect(renderBudgets(config, 15 * day)).toContain('$20.00 of $100.00  15 of 30 days, resets 1970-01-31 00:00 UTC  yes')
  const hours: InstallConfig = {
    ...config,
    integrations: config.integrations?.map((lane) => {
      if (lane.budget === undefined) return lane
      return { ...lane, budget: { ...lane.budget, period: { startsAt: 0, endsAt: 5 * 3_600_000 }, resetRule: { previousResetAt: 0, nextResetAt: 5 * 3_600_000 }, readings: [] } }
    }) ?? [],
  }
  expect(renderBudgets(hours, 2 * 3_600_000 + 1)).toContain('unknown of $100.00  2 of 5 hours, resets 1970-01-01 05:00 UTC  maybe')
  expect(renderBudgets(config, 31 * day)).toContain('$100.00  period ended 1970-01-31 00:00 UTC  maybe')
})

test('shows maybe when a lane has no reading instead of treating it as zero spend', () => {
  const withoutReading: InstallConfig = {
    ...config,
    integrations: config.integrations?.map((lane) => {
      if (lane.budget === undefined) return lane
      return { ...lane, budget: { ...lane.budget, readings: [] } }
    }) ?? [],
  }
  expect(renderBudgets(withoutReading, 15 * day)).toContain('day-job  unknown of $100.00  15 of 30 days, resets 1970-01-31 00:00 UTC  maybe')
  expect(renderBudgets(withoutReading, 15 * day)).toContain('No usage reading exists')
})

test('shows maybe with the reading age once a reading outlives its lane limit', () => {
  const month: InstallConfig = {
    ...config,
    integrations: config.integrations?.map((lane) => {
      if (lane.budget === undefined) return lane
      return {
        ...lane,
        budget: {
          ...lane.budget,
          readings: [{ at: day, amount: 20, unit: 'USD', source: 'measured' as const }],
        },
      }
    }) ?? [],
  }
  expect(renderBudgets(month, day)).toContain('day-job  $20.00 of $100.00  1 of 30 days, resets 1970-01-31 00:00 UTC  no')
  const fortnight = renderBudgets(month, 15 * day)
  expect(fortnight).toContain('day-job  $20.00 of $100.00  15 of 30 days, resets 1970-01-31 00:00 UTC  maybe')
  expect(fortnight).toContain('14 days old')
})

const minute = 60_000
const pools = (reading?: PoolBudgetReading): PoolSnapshot => ({
  pools: { 'day-job': { concurrency: 1, budget: { shape: 'window', ceilingPct: 90 } } },
  readings: reading === undefined ? {} : { 'day-job': reading },
})
const windowRead = (percent: number, readAt: number, held?: 'five-hour' | 'week' | 'day-share'): PoolBudgetReading => ({
  shape: 'window',
  percent: spentShare(percent),
  readAt: instant(readAt),
  ...(held === undefined ? {} : { held }),
})

test('marks an estimated reading and its forecast, and leaves a measured one unmarked', () => {
  const estimated: InstallConfig = {
    ...config,
    integrations: config.integrations?.map((lane) => {
      if (lane.budget === undefined) return lane
      return { ...lane, budget: { ...lane.budget, readings: [{ at: 15 * day, amount: 20, unit: 'USD', source: 'estimated' as const }] } }
    }) ?? [],
  }
  expect(renderBudgets(estimated, 15 * day)).toContain('day-job  $20.00 (estimate) of $100.00  15 of 30 days, resets 1970-01-31 00:00 UTC  yes (estimate)')
  expect(renderBudgets(config, 15 * day)).toContain('day-job  $20.00 of $100.00  15 of 30 days, resets 1970-01-31 00:00 UTC  yes')
  expect(renderBudgets(config, 15 * day)).not.toContain('estimate')
})

test('says the pool state was not read when the command has no current snapshot', () => {
  expect(renderBudgets(config, 15 * day)).toContain('day-job  $20.00 of $100.00  15 of 30 days, resets 1970-01-31 00:00 UTC  yes  pool not read')
})

test('shows a fresh pool reading beside the period forecast', () => {
  const now = 100 * minute
  const output = renderBudgets(atNow(now), now, pools(windowRead(40, now - minute)))
  expect(output).toContain('16 of 33 hours, resets 1970-01-01 18:20 UTC  yes  pool open: 40% of 90%')
})

test('says the pool is unknown when the snapshot has no reading for it', () => {
  const now = 100 * minute
  expect(renderBudgets(atNow(now), now, pools())).toContain('yes  pool unknown: no reading')
})

test('says the pool is unknown when its reading is past the pool reading age', () => {
  const now = 100 * minute
  expect(renderBudgets(atNow(now), now, pools(windowRead(40, now - 20 * minute)))).toContain('yes  pool unknown: reading 20 minutes old')
})

test('names a held pool and its limit without turning the month forecast into no', () => {
  const now = 100 * minute
  const output = renderBudgets(atNow(now), now, pools(windowRead(95, now - minute, 'five-hour')))
  expect(output).toContain('yes  pool held: five-hour window at 95% of 90%')
})

test('names a benched parent as the hold on its child pool', () => {
  const now = 100 * minute
  const snapshot: PoolSnapshot = {
    pools: {
      provider: { concurrency: 1, benched: true },
      'day-job': { concurrency: 1, parent: 'provider', budget: { shape: 'window', ceilingPct: 90 } },
    },
    readings: { 'day-job': windowRead(10, now - minute) },
  }
  expect(renderBudgets(atNow(now), now, snapshot)).toContain('yes  pool held: provider benched')
})

test('positronic budgets reads the saved instance config without asking a question', async () => {
  const root = await mkdtemp(join(tmpdir(), 'positronic-budgets-'))
  const folder = join(root, 'instance')
  const now = Date.now()
  try {
    await mkdir(folder)
    const configured: InstallConfig = {
      ...config,
      folder,
      scope: { repos: [folder], recall: join(folder, 'recall'), vault: join(folder, 'vault') },
      integrations: config.integrations?.map((lane) => {
        if (lane.budget === undefined) return lane
        return {
          ...lane,
          budget: {
            ...lane.budget,
            period: { startsAt: now - 50_000, endsAt: now + 50_000 },
            resetRule: { previousResetAt: now - 50_000, nextResetAt: now + 50_000 },
            maxReadingAgeMs: 3_600_000,
            readings: [{ at: now - 25_000, amount: 20, unit: 'USD', source: 'measured' as const }],
          },
        }
      }) ?? [],
    }
    await writeConfig(configured)
    const output = execFileSync(resolve('node_modules/.bin/tsx'), [
      resolve('apps/cli/src/bin.ts'), 'budgets', '--folder', folder,
    ], { encoding: 'utf8', timeout: 10_000 })
    expect(output).toMatch(/day-job {2}\$20\.00 of \$100\.00 {2}\d+ of 100 seconds, resets \d{4}-\d\d-\d\d \d\d:\d\d UTC {2}yes {2}pool not read/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('positronic budgets --folder . and ./ read the caller\'s directory like its absolute path', async () => {
  const root = await mkdtemp(join(tmpdir(), 'positronic-budgets-relative-'))
  const folder = join(root, 'instance')
  try {
    await mkdir(folder)
    await writeConfig({
      ...config,
      folder,
      scope: { repos: [folder], recall: join(folder, 'recall'), vault: join(folder, 'vault') },
      integrations: [{ name: 'day-job', harness: 'codex', modelFamilies: [] }],
    })
    const env = { ...process.env, HOME: join(root, 'home'), XDG_STATE_HOME: join(root, 'state') }
    const budgets = (given: string): string => execFileSync(resolve('node_modules/.bin/tsx'), [
      resolve('apps/cli/src/bin.ts'), 'budgets', '--folder', given,
    ], { cwd: folder, env, encoding: 'utf8', timeout: 10_000 })
    const absolute = budgets(folder)
    expect(absolute).toBe('day-job  budget not configured  maybe  pool not read\n')
    expect(budgets('.')).toBe(absolute)
    expect(budgets('./')).toBe(absolute)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
