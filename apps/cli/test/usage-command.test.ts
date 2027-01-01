import { cp, mkdtemp, mkdir, rm } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { expect, test, vi } from 'vitest'
import { register, usage } from '../src/usage-command.js'
import { questions, writeConfig } from '../src/install-config.js'

const record = (over: Partial<{
  install: { agent: string; configPath: string }
  runner: 'claude' | 'codex' | 'pi' | 'cursor' | 'copilot'
  unit: 'dollars' | 'tokens' | 'aic' | 'percent'
  window: string
  used: number | null
  remaining: number | null
  resetAt: string | null
  readAt: string
  source: string
  unavailableReason: string | null
}> = {}) => ({
  install: { agent: 'nova', configPath: '/instance/assistant.json' },
  runner: 'codex' as const,
  unit: 'percent' as const,
  window: 'week',
  used: 47,
  remaining: 53,
  resetAt: null,
  readAt: '2026-10-15T12:00:00.000Z',
  source: 'codex_usage.py',
  unavailableReason: null,
  ...over,
})

async function withState(run: (folder: string) => Promise<void>): Promise<void> {
  const folder = await mkdtemp(join(tmpdir(), 'positronic-usage-'))
  try { await run(folder) } finally { await rm(folder, { recursive: true, force: true }) }
}

async function writeReading(folder: string, pool: string, value: ReturnType<typeof record>): Promise<void> {
  const directory = join(folder, 'readings')
  await mkdir(directory, { recursive: true })
  const { writeFile } = await import('node:fs/promises')
  await writeFile(join(directory, `${pool}.json`), `${JSON.stringify(value)}\n`)
}

test('prints a fresh percentage as used and left', async () => {
  await withState(async folder => {
    await writeReading(folder, 'codex', record())
    const output = await usage(folder, ['codex'], new Date('2026-10-15T12:05:00.000Z'))
    expect(output).toContain('codex: 47% used, 53% left')
    expect(output).toContain('(week window, resets unknown)')
    expect(output).not.toContain('stale')
  })
})

test('marks a stale reading and shows its age', async () => {
  await withState(async folder => {
    await writeReading(folder, 'codex', record({ readAt: '2026-10-15T11:40:00.000Z' }))
    const output = await usage(folder, ['codex'], new Date('2026-10-15T12:05:00.000Z'))
    expect(output).toContain('codex: 47% used, 53% left (stale, 25m old)')
  })
})

test('labels an unavailable reading unknown', async () => {
  await withState(async folder => {
    await writeReading(folder, 'codex', record({ used: null, remaining: null, unavailableReason: 'reader unavailable' }))
    expect(await usage(folder, ['codex'], new Date('2026-10-15T12:05:00.000Z'))).toContain('codex: unknown')
  })
})

test('preserves a percentage above 100 and labels it used', async () => {
  await withState(async folder => {
    await writeReading(folder, 'codex', record({ used: 108, remaining: null }))
    const output = await usage(folder, ['codex'], new Date('2026-10-15T12:05:00.000Z'))
    expect(output).toContain('codex: 108% used')
  })
})

test('prints configured pools as unknown when there are no readings', async () => {
  await withState(async folder => {
    expect(await usage(folder, ['claude', 'codex'], new Date('2026-10-15T12:05:00.000Z'))).toBe('claude: unknown\ncodex: unknown\n')
  })
})

test('returns JSON with a status and the reading age', async () => {
  await withState(async folder => {
    await writeReading(folder, 'codex', record())
    const output = await usage(folder, ['codex'], new Date('2026-10-15T12:05:00.000Z'), true)
    expect(JSON.parse(output)).toEqual({ pools: [{
      pool: 'codex', status: 'fresh', used: 47, left: 53, unit: 'percent', ageMinutes: 5,
      window: 'week', resetAt: null, readAt: '2026-10-15T12:00:00.000Z', source: 'codex_usage.py',
    }] })
  })
})

test('distinguishes equal amounts reported for different windows', async () => {
  await withState(async folder => {
    await writeReading(folder, 'codex', record({ window: 'five-hour', resetAt: '2026-10-15T13:00:00.000Z' }))
    await writeReading(folder, 'pi', record({ window: 'week', resetAt: '2026-10-18T12:00:00.000Z' }))
    const output = await usage(folder, ['codex', 'pi'], new Date('2026-10-15T12:05:00.000Z'))
    expect(output).toContain('codex: 47% used, 53% left (five-hour window, resets 2026-10-15T13:00:00.000Z)')
    expect(output).toContain('pi: 47% used, 53% left (week window, resets 2026-10-18T12:00:00.000Z)')
  })
})

test('labels a recently read window historical after its stated reset', async () => {
  await withState(async folder => {
    await writeReading(folder, 'codex', record({ resetAt: '2026-10-15T12:01:00.000Z' }))
    const output = await usage(folder, ['codex'], new Date('2026-10-15T12:05:00.000Z'))
    expect(output).toContain('codex: 47% used, 53% left (historical week window; reset 2026-10-15T12:01:00.000Z)')
    expect(output).not.toContain('0%')
  })
})

test('marks a future reading timestamp uncertain and preserves the timestamp in JSON', async () => {
  await withState(async folder => {
    await writeReading(folder, 'codex', record({ readAt: '2026-10-15T12:05:01.000Z' }))
    const output = await usage(folder, ['codex'], new Date('2026-10-15T12:05:00.000Z'), true)
    expect(JSON.parse(output).pools[0]).toMatchObject({
      status: 'uncertain', ageMinutes: null, readAt: '2026-10-15T12:05:01.000Z',
    })
    expect(await usage(folder, ['codex'], new Date('2026-10-15T12:05:00.000Z')))
      .toContain('codex: 47% used, 53% left (timestamp uncertain: 2026-10-15T12:05:01.000Z is in the future)')
  })
})

test('never prints a percent without saying used or left', async () => {
  await withState(async folder => {
    await writeReading(folder, 'codex', record({ used: 108, remaining: 0 }))
    const output = await usage(folder, ['codex'], new Date('2026-10-15T12:05:00.000Z'))
    for (const match of output.matchAll(/\d+(?:\.\d+)?%/g)) {
      expect(output.slice(match.index, match.index + match[0].length + 10)).toMatch(/^\d+(?:\.\d+)?% (?:used|left)/)
    }
  })
})

test('registers the usage command by name', () => {
  const add = vi.fn()
  register({ add })
  expect(add).toHaveBeenCalledWith('usage', expect.any(Function))
})

test('the positronic command prints a fresh usage reading from its instance', async () => {
  const home = await mkdtemp(join(tmpdir(), 'positronic-usage-cli-'))
  try {
    const folder = join(home, 'instance')
    await cp(resolve('skeleton'), folder, { recursive: true })
    const answers = ['nova', folder, 'codex', 'codex,pi', '']
    const config = await questions(async () => answers.shift()!, home)
    await writeConfig(config)
    await writeReading(join(home, 'positronic', 'nova'), 'codex', record({ readAt: new Date().toISOString() }))

    const bin = fileURLToPath(new URL('../src/bin.ts', import.meta.url))
    const tsx = fileURLToPath(new URL('../../../node_modules/.bin/tsx', import.meta.url))
    const { stdout } = await promisify(execFile)(tsx, [bin, 'usage', '--folder', folder], {
      env: { ...process.env, XDG_STATE_HOME: home },
      timeout: 30000,
    })
    expect(stdout).toContain('codex: 47% used, 53% left')
  } finally { await rm(home, { recursive: true, force: true }) }
})

test('the positronic command returns usage pools as JSON', async () => {
  const home = await mkdtemp(join(tmpdir(), 'positronic-usage-cli-'))
  try {
    const folder = join(home, 'instance')
    await cp(resolve('skeleton'), folder, { recursive: true })
    const answers = ['nova', folder, 'codex', 'codex,pi', '']
    const config = await questions(async () => answers.shift()!, home)
    await writeConfig(config)
    await writeReading(join(home, 'positronic', 'nova'), 'codex', record({ readAt: new Date().toISOString() }))

    const bin = fileURLToPath(new URL('../src/bin.ts', import.meta.url))
    const tsx = fileURLToPath(new URL('../../../node_modules/.bin/tsx', import.meta.url))
    const { stdout } = await promisify(execFile)(tsx, [bin, 'usage', '--folder', folder, '--json'], {
      env: { ...process.env, XDG_STATE_HOME: home },
      timeout: 30000,
    })
    expect(JSON.parse(stdout)).toMatchObject({ pools: [
      { pool: 'codex', status: 'fresh', used: 47, left: 53 },
      { pool: 'pi', status: 'unknown' },
    ] })
    expect(JSON.parse(stdout).pools.map((pool: { pool: string }) => pool.pool)).toEqual(['codex', 'pi'])
  } finally { await rm(home, { recursive: true, force: true }) }
})

test('the positronic command requires a folder for usage', async () => {
  const bin = fileURLToPath(new URL('../src/bin.ts', import.meta.url))
  const tsx = fileURLToPath(new URL('../../../node_modules/.bin/tsx', import.meta.url))
  const failed = await promisify(execFile)(tsx, [bin, 'usage']).then(
    () => null,
    (thrown: unknown) => thrown as { code?: number; stderr?: string },
  )
  expect(failed?.code).toBe(1)
  expect(failed?.stderr).toContain('usage: positronic usage --folder <instance folder> [--json]')
})
