import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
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
    expect(invoke(['help', 'week']).stdout).toContain('usage: positronic week --folder <instance folder>')
  } finally { await rm(root, { recursive: true, force: true }) }
}, 60_000)

/** A reader that prints `source` through this Node, so the test names no tool of the host's. */
const reader = (source: string) => ({ command: [process.execPath, '-e', source] })
const prints = (value: unknown) => reader(`process.stdout.write(${JSON.stringify(JSON.stringify(value))})`)
const meter = (command: ReturnType<typeof reader>) => ({ concurrency: 0, budget: { shape: 'metered' as const, reader: command } })

test('week prints the dollars left in each metered pool, and unknown rather than zero when the reader gives none', async () => {
  const root = await mkdtemp(join(tmpdir(), 'positronic-week-'))
  try {
    const config = await instance(root)
    await writeConfig({
      ...config,
      pools: {
        codex: { concurrency: 2 },
        // Reads the folder it is run in, which is where the instance keeps its own reader and credential.
        'api-credit': meter(reader(`process.stdout.write(JSON.stringify({ leftUsd: require('fs').existsSync('positronic.config.json') ? 12.5 : 1 }))`)),
        overdrawn: meter(prints({ leftUsd: -1.2 })),
        failing: meter(reader('process.stdout.write(JSON.stringify({ leftUsd: 5 })); process.exit(1)')),
        stale: meter(prints({ leftUsd: 5, stale: true })),
        noisy: meter(reader(`process.stdout.write('not json')`)),
        missing: meter({ command: [join(root, 'no-such-reader')] }),
      },
    })
    const at = ['--folder', config.folder, '--at', '2026-11-18T09:00:00Z']
    const text = await week(at)
    expect(text.stderr).toBe('')
    expect(text.code).toBe(0)
    expect(text.stdout.trimEnd().split('\n').filter((line) => line.startsWith('pool '))).toEqual([
      'pool api-credit: $12.50 left',
      'pool overdrawn: -$1.20 left',
      'pool failing: dollars left unknown',
      'pool stale: dollars left unknown',
      'pool noisy: dollars left unknown',
      'pool missing: dollars left unknown',
    ])
    const json = JSON.parse((await week([...at, '--json'])).stdout) as { meters: unknown }
    expect(json.meters).toEqual([
      { pool: 'api-credit', leftUsd: 12.5 },
      { pool: 'overdrawn', leftUsd: -1.2 },
      { pool: 'failing', leftUsd: null },
      { pool: 'stale', leftUsd: null },
      { pool: 'noisy', leftUsd: null },
      { pool: 'missing', leftUsd: null },
    ])
  } finally { await rm(root, { recursive: true, force: true }) }
})

test.each([
  [-0.001, '$0.00'], [-0.0049, '$0.00'], [-0, '$0.00'], [0.001, '$0.00'],
  [-0.006, '-$0.01'], [-0.01, '-$0.01'], [-1.2, '-$1.20'],
])('a balance of %d prints as %s', (leftUsd, printed) => {
  expect(formatWeek({ meters: [{ pool: 'api-credit', leftUsd }] } as unknown as WeekReport)).toBe(`pool api-credit: ${printed} left\n`)
})

test('a reader that will not die and a reader that cannot start cost their own line and nothing else', async () => {
  const root = await mkdtemp(join(tmpdir(), 'positronic-week-'))
  try {
    const config = await instance(root)
    await writeFile(join(root, 'a-file'), '')
    // Ignores SIGTERM and leaves a child of its own holding the pipe, as a shell script's last command does.
    const stubborn = `process.on('SIGTERM', () => {}); require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 16000)'], { stdio: 'inherit' }); setTimeout(() => {}, 16000)`
    await writeConfig({
      ...config,
      pools: {
        hung: meter(reader(stubborn)),
        unstartable: meter({ command: [join(root, 'a-file', 'reader')] }),
        good: meter(prints({ leftUsd: 3 })),
      },
    })
    const before = Date.now()
    const result = await week(['--folder', config.folder])
    expect(Date.now() - before).toBeLessThan(14_000)
    expect(result.stderr).toBe('')
    expect(result.stdout.trimEnd().split('\n').filter((line) => line.startsWith('pool '))).toEqual([
      'pool hung: dollars left unknown',
      'pool unstartable: dollars left unknown',
      'pool good: $3.00 left',
    ])
  } finally { await rm(root, { recursive: true, force: true }) }
}, 30_000)
