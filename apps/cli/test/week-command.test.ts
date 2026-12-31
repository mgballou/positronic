import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from 'vitest'
import { EMPTY_RUN_STATE, dayIndexOf, instant, nextWeekResetAt, percent, rollCrossedBy, weekCapFor, weekHeadroomPct, weekResetAt } from '@positronic/deciding'
import { seedFor } from '../../daemon/src/continuation.js'
import { questions, writeConfig } from '../src/install-config.js'
import { formatWeek, week, type WeekReport } from '../src/week-command.js'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')

async function instance(root: string) {
  const folder = join(root, 'instance')
  await mkdir(folder)
  const answers = ['nova', folder, 'codex', '', 'night@23:00-07:00']
  const config = await questions(async () => answers.shift()!, join(root, 'home'))
  await writeConfig(config)
  return config
}

test('week --json at a fixed --at equals the deciding functions called directly', async () => {
  const root = await mkdtemp(join(tmpdir(), 'positronic-week-'))
  try {
    const config = await instance(root)
    const state = EMPTY_RUN_STATE(seedFor(config))
    for (const at of ['2026-11-16T09:00:00Z', '2026-11-17T08:59:00Z', '2026-11-17T09:00:00Z', '2026-11-23T03:30:00-05:00']) {
      const now = instant(Date.parse(at))
      const result = await week(['--folder', config.folder, '--at', at, '--json'], () => { throw new Error('the clock must not be read when --at is given') })
      expect(result.stderr).toBe('')
      expect(result.code).toBe(0)
      expect(JSON.parse(result.stdout)).toEqual({
        at: new Date(now).toISOString(),
        zone: state.zone,
        resetAt: new Date(weekResetAt(now, state.weekPlan, state.zone)).toISOString(),
        nextResetAt: new Date(nextWeekResetAt(now, state.weekPlan, state.zone)).toISOString(),
        dayIndex: dayIndexOf(now, state.weekPlan, state.zone),
        role: state.weekRole,
        capPct: weekCapFor(state, now),
        weekPct: null,
        headroomPct: null,
        startedAt: null,
        rolledAt: null,
      })
    }

    const started = instant(Date.parse('2026-11-16T23:05:00Z'))
    const later = instant(Date.parse('2026-11-17T09:30:00Z'))
    const run = { ...state, startedAt: started }
    const rolled = JSON.parse((await week(['--folder', config.folder, '--at', '2026-11-17T09:30:00Z', '--started', '2026-11-16T23:05:00Z', '--json'])).stdout) as Record<string, unknown>
    expect(rolled['capPct']).toBe(weekCapFor(run, later))
    expect(rolled['rolledAt']).toBe(new Date(rollCrossedBy(started, later, state.weekPlan, state.zone)!).toISOString())
    expect(rolled['startedAt']).toBe('2026-11-16T23:05:00.000Z')

    // The figure the week report exists to hand over: the cap less the week used, as the engine works it out.
    const at = instant(Date.parse('2026-11-18T09:00:00Z'))
    const read = JSON.parse((await week(['--folder', config.folder, '--at', '2026-11-18T09:00:00Z', '--week', '42', '--json'])).stdout) as Record<string, unknown>
    expect(read['weekPct']).toBe(42)
    expect(read['headroomPct']).toBe(weekHeadroomPct(weekCapFor(state, at), percent(42)))
    expect(read['headroomPct']).not.toBeNull()
    expect((await week(['--folder', config.folder, '--week', 'lots'])).stderr).toContain('--week needs the percent of the week used')
    expect((await week(['--folder', config.folder, '--week', '140'])).stderr).toContain('--week needs the percent of the week used')

    expect((await week(['--folder', config.folder, '--at', '2026-11-16T09:00'])).stderr).toContain('--at needs an ISO time with Z or an offset')
    expect((await week(['--at', '2026-11-16T09:00:00Z'])).stderr).toBe('usage: positronic week --folder <instance folder> [--at <ISO time>] [--started <ISO time>] [--week <percent used>] [--readings <tick file>] [--lane <lane>] [--json]\n')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('positronic week is wired into the CLI and prints the same report', async () => {
  const root = await mkdtemp(join(tmpdir(), 'positronic-week-cli-'))
  try {
    const config = await instance(root)
    const env = { ...process.env, HOME: join(root, 'home'), XDG_CONFIG_HOME: join(root, 'home/.config'), XDG_STATE_HOME: join(root, 'home/.local/state'), XDG_DATA_HOME: join(root, 'home/.local/share') }
    const invoke = (args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', join(repo, 'apps/cli/src/bin.ts'), ...args], { cwd: repo, env, encoding: 'utf8', timeout: 30_000 })
    const printed = invoke(['week', '--folder', config.folder, '--at', '2026-11-16T09:00:00Z', '--json'])
    expect(printed.status, printed.stderr).toBe(0)
    expect(printed.stdout).toBe((await week(['--folder', config.folder, '--at', '2026-11-16T09:00:00Z', '--json'])).stdout)
    const text = invoke(['week', '--folder', config.folder, '--at', '2026-11-16T09:00:00Z'])
    expect(text.stdout).toContain('dayIndex: ')
    expect(text.stdout).toContain('rolledAt: none')
    expect(invoke(['--help']).stdout).toContain('Week: week --folder <instance folder>')
  } finally { await rm(root, { recursive: true, force: true }) }
}, 60_000)

test('week reads recorded meter balances without running their commands', async () => {
  const root = await mkdtemp(join(tmpdir(), 'positronic-week-'))
  try {
    const config = await instance(root)
    const invoked = join(root, 'invoked')
    const reader = { command: [process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(invoked)}, '')`] }
    const meter = { concurrency: 0, budget: { shape: 'metered' as const, reader } }
    await writeConfig({ ...config, pools: { 'api-credit': meter, overdrawn: meter, missing: meter } })
    const state = join(root, 'state')
    const run = join(state, 'positronic', config.name, 'runs', 'reader-test')
    await mkdir(run, { recursive: true })
    const at = Date.now()
    const samples = [{ pool: 'api-credit', leftUsd: 12.5 }, { pool: 'overdrawn', leftUsd: -1.2 }]
    await writeFile(join(run, 'log.jsonl'), samples.map(({ pool, leftUsd }, index) => JSON.stringify({
      kind: 'pool.budget_read', at, id: String(index + 1).padStart(12, '0'), pool, reading: { shape: 'metered', leftUsd },
    })).join('\n') + '\n')
    const args = ['--folder', config.folder, '--at', new Date(at).toISOString()]
    const env = { HOME: join(root, 'home'), XDG_STATE_HOME: state }
    const text = await week(args, Date.now, env)
    expect(text.stderr).toBe('')
    expect(text.stdout).toContain('pool api-credit — $12.50 left')
    expect(text.stdout).toContain('pool overdrawn — -$1.20 left')
    expect(text.stdout).toContain('pool missing — no reading')
    expect(JSON.parse((await week([...args, '--json'], Date.now, env)).stdout).meters).toEqual([
      samples[0], { pool: 'missing', leftUsd: null }, samples[1],
    ])
    await expect(stat(invoked)).rejects.toMatchObject({ code: 'ENOENT' })
  } finally { await rm(root, { recursive: true, force: true }) }
})

test.each([
  [-0.001, '$0.00'], [-0.0049, '$0.00'], [-0, '$0.00'], [0.001, '$0.00'],
  [-0.006, '-$0.01'], [-0.01, '-$0.01'], [-1.2, '-$1.20'],
])('a balance of %d prints as %s', (leftUsd, printed) => {
  expect(formatWeek({ meters: [{ pool: 'api-credit', leftUsd }] } as unknown as WeekReport)).toBe(`pool api-credit: ${printed} left\n`)
})
