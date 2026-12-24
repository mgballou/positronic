import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, it } from 'vitest'

import { questions, writeConfig } from '../src/install-config.js'
import { remindCommand } from '../src/remind-command.js'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
let scratch = ''
let env: NodeJS.ProcessEnv

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'positronic-remind-'))
  env = { PATH: process.env.PATH, HOME: scratch, XDG_STATE_HOME: join(scratch, 'state'), TZ: 'America/New_York' }
  const answers = ['nova', scratch, 'claude', '', '']
  await writeConfig(await questions(async () => answers.shift()!, scratch))
})
afterEach(() => rm(scratch, { recursive: true, force: true }))

const file = () => readFile(join(scratch, 'reminders.md'), 'utf8')
/** 02:00 UTC on 11 June is still 10 June in New York. */
const JUNE = Date.parse('2026-06-11T02:00:00Z')
const remind = (args: string[], now = JUNE) => remindCommand([...args, '--folder', scratch], env, () => now)
/** The command as a person runs it: the real entry in its own process, from the instance folder. */
const spawned = (...args: string[]) => new Promise<{ code: number; stdout: string; stderr: string }>((done) => {
  execFile(process.execPath, ['--import', join(repo, 'node_modules/tsx/dist/esm/index.mjs'), join(repo, 'apps/cli/src/bin.ts'), 'remind', ...args], { cwd: scratch, env },
    (error, stdout, stderr) => done({ code: typeof error?.code === 'number' ? error.code : error ? -1 : 0, stdout, stderr }))
})

it('adds, lists, snoozes and closes reminders through the real command', async () => {
  expect(await spawned('add', '2999-11-03', 'Renew', 'the certificate')).toEqual({ code: 0, stdout: 'Reminder 1 added for 2999-11-03: Renew the certificate\n', stderr: '' })
  expect((await spawned('add', '2999-10-31', 'every', 'month', 'Close the books')).stdout).toBe('Reminder 2 added for 2999-10-31, every month: Close the books\n')
  expect((await spawned('list')).stdout).toBe('2  2999-10-31  every month: Close the books\n1  2999-11-03: Renew the certificate\n')
  expect((await spawned('snooze', '1', '2999-11-09')).stdout).toBe('Reminder 1 snoozed to 2999-11-09: Renew the certificate\n')
  expect((await spawned('done', '2')).stdout).toBe('Reminder 2 done; next on 2999-11-30: Close the books\n')
  expect((await spawned('done', '1')).stdout).toBe('Reminder 1 done: Renew the certificate\n')
  expect((await spawned('list')).stdout).toBe('2  2999-11-30  every month: Close the books\n')
  expect(await file()).toContain('- [x] 1 2999-11-03, snoozed to 2999-11-09: Renew the certificate\n- [ ] 2 2999-11-30 every month on day 31: Close the books\n')
}, 120_000)

it('loses no reminder when several are added at once', async () => {
  const results = await Promise.all(Array.from({ length: 12 }, (_, n) => remind(['add', '2026-11-03', `item ${n}`])))
  expect(results.map((result) => result.code)).toEqual(Array(12).fill(0))
  expect((await file()).match(/^- \[ \] \d+ /gm)).toHaveLength(12)
  expect(new Set((await file()).match(/^- \[ \] \d+ /gm)).size).toBe(12)
})

it('reads today in the instance zone', async () => {
  await remind(['add', '2026-06-10', 'Renew'])
  expect((await remind(['list'])).stdout).toBe('1  2026-06-10: Renew (due today)\n')
  expect((await remind(['list'], JUNE + 2 * 86_400_000)).stdout).toBe('1  2026-06-10: Renew (2 days late)\n')
  expect((await remind(['snooze', '1', '2026-06-09'])).stderr).toContain('2026-06-09')
  expect((await remind(['snooze', '1', '2026-06-11'])).code).toBe(0)
})

it('refuses what it cannot take and writes nothing', async () => {
  for (const args of [[], ['add'], ['add', '2026-11-03'], ['add', '2026-11-03', 'every month'], ['add', 'november', 'Renew'], ['done'], ['done', 'x'], ['snooze', '1'], ['list', 'extra'], ['other']]) {
    const result = await remind(args)
    expect([args, result.code, result.stdout]).toEqual([args, 2, ''])
  }
  expect((await remind(['done', '4'])).stderr).toContain('No reminder 4')
  await expect(file()).rejects.toThrow('ENOENT')
})

it('refuses a bad file with the line named and leaves it alone', async () => {
  const bad = '# Reminders\n- [ ] 1 2026-11-31: Renew\n'
  await writeFile(join(scratch, 'reminders.md'), bad)
  for (const args of [['add', '2026-11-03', 'More'], ['list'], ['done', '1'], ['snooze', '1', '2026-12-01']]) {
    const result = await remind(args)
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('line 2: 2026-11-31 is not a day')
  }
  expect(await file()).toBe(bad)
})
