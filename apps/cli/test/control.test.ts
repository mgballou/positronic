/**
 * Acceptance: the CLI writes each control verb as a record the
 * records package accepts, and refuses anything else before a file exists.
 */

import { execFile } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { CONTROL_VERBS, ControlFileSchema } from '@positronic/records'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { REFUSED, USAGE, WRITTEN, controlDir, run } from '../src/control.js'

const box = { state: '' }
beforeEach(async () => {
  box.state = await mkdtemp(join(tmpdir(), 'positronic-cli-'))
})
afterEach(async () => {
  await rm(box.state, { recursive: true, force: true })
})

const env = (): Record<string, string> => ({ XDG_STATE_HOME: box.state, POSITRONIC_INSTANCE: 'day-job' })
const dir = (): string => join(box.state, 'positronic', 'day-job', 'control')
const files = async (): Promise<string[]> => readdir(dir()).catch(() => [])
const bin = fileURLToPath(new URL('../src/bin.ts', import.meta.url))
const tsx = fileURLToPath(new URL('../../../node_modules/.bin/tsx', import.meta.url))
const exec = promisify(execFile)

describe('positronic <verb>', () => {
  it('writes each verb as a control file the records package accepts', async () => {
    for (const verb of CONTROL_VERBS) {
      const result = await run([verb, '--run', 'run-1'], env())
      expect(result.code).toBe(WRITTEN)
      const written = JSON.parse(await readFile(result.stdout.trim(), 'utf8')) as unknown
      expect(ControlFileSchema.parse(written)).toEqual({
        kind: 'control', verb, origin: { kind: 'human', via: 'cli' }, runId: 'run-1',
      })
    }
    expect(await files()).toHaveLength(CONTROL_VERBS.length)
  })

  it('writes the line --pct names on override-week, and the sender --session or --via names', async () => {
    const line = await run(['override-week', '--run', 'run-1', '--pct', '85', '--session', 'desk-1'], env())
    expect(line.code).toBe(WRITTEN)
    expect(ControlFileSchema.parse(JSON.parse(await readFile(line.stdout.trim(), 'utf8')))).toEqual({
      kind: 'control', verb: 'override-week', origin: { kind: 'agent', session: 'desk-1' }, runId: 'run-1', pct: 85,
    })
    const chat = await run(['stop', '--run', 'run-1', '--via', 'chat'], env())
    expect(JSON.parse(await readFile(chat.stdout.trim(), 'utf8'))).toMatchObject({ origin: { kind: 'human', via: 'chat' } })
  })

  it('refuses a control record with a line on any verb but override-week', () => {
    expect(ControlFileSchema.safeParse({ kind: 'control', verb: 'stop', origin: { kind: 'human', via: 'cli' }, runId: 'r', pct: 85 }).success).toBe(false)
    expect(ControlFileSchema.safeParse({ kind: 'control', verb: 'override-week', origin: { kind: 'human', via: 'cli' }, runId: 'r', pct: 101 }).success).toBe(false)
  })

  it('gives two writes in one millisecond two files', async () => {
    const now = (): number => 1_787_461_650_000
    const [a, b] = await Promise.all([run(['stop', '--run', 'r'], env(), now), run(['stop', '--run', 'r'], env(), now)])
    expect(a?.code).toBe(WRITTEN)
    expect(b?.code).toBe(WRITTEN)
    expect(a?.stdout).not.toBe(b?.stdout)
    expect(await files()).toHaveLength(2)
  })

  it('takes --instance over POSITRONIC_INSTANCE', async () => {
    const result = await run(['ground', '--run', 'r', '--instance', 'night'], env())
    expect(result.code).toBe(WRITTEN)
    expect(result.stdout.startsWith(join(box.state, 'positronic', 'night', 'control'))).toBe(true)
  })

  it.each([
    [['hold', '--run', 'r'], 'Unknown command "hold"'],
    [['stop'], '--run is required'],
    [[], 'name a verb'],
    [['stop', 'now', '--run', 'r'], 'unexpected argument now'],
    [['stop', '--run', 'r', '--lane', 'noon'], '--lane is only for override-week and restore-week-cap'],
    [['stop', '--run', 'r', '--instance', '../other'], 'not a plain instance name'],
    [['override-week'], '--run or --lane is required'],
    [['override-week', '--run', 'r', '--lane', 'night'], 'give --run or --lane, not both'],
    [['override-week', '--run', 'r', '--for', '2026-11-16'], '--for needs --lane'],
    [['override-week', '--lane', 'night', '--for', '16 Nov'], '--for needs the night as YYYY-MM-DD'],
    [['override-week', '--lane', 'Night'], 'Night is not a lane name'],
    [['override-week', '--run', 'r', '--pct', '0'], '--pct needs a percent above 0 and at most 100'],
    [['override-week', '--run', 'r', '--pct', '101'], '--pct needs a percent above 0 and at most 100'],
    [['override-week', '--run', 'r', '--pct', 'most'], '--pct needs a percent above 0 and at most 100'],
    [['restore-week-cap', '--run', 'r', '--pct', '85'], '--pct is only for override-week'],
    [['override-week', '--run', 'r', '--session', 'a', '--via', 'cli'], 'give --session or --via, not both'],
    [['stop', '--run', 'r', '--via', 'email'], '--via is chat or cli'],
  ])('refuses %j as usage and writes nothing', async (argv, why) => {
    const result = await run(argv, env())
    expect(result.code).toBe(USAGE)
    expect(result.stderr).toContain(why)
    expect(await files()).toEqual([])
  })

  it('refuses a record the schema refuses, before any file exists', async () => {
    const result = await run(['stop', '--run', ''], env())
    expect(result.code).toBe(REFUSED)
    expect(result.stderr).toContain('record refused before writing')
    expect(await files()).toEqual([])
  })

  it('needs an instance', async () => {
    const result = await run(['stop', '--run', 'r'], { XDG_STATE_HOME: box.state })
    expect(result.code).toBe(USAGE)
  })
})

describe('positronic answer', () => {
  it('writes recovery, queue-edit and receipt answers through the real CLI entry point', async () => {
    const origin = { kind: 'human', via: 'cli' }
    const answers: unknown[] = [
      { kind: 'recovery', runId: 'run-2', promptId: 'prompt-2', answers: 'Resolved the issue.', outcome: { kind: 'recovered', commands: [] } },
      { kind: 'add', task: { id: 'task-1', budget: 10, minutes: 5, lock: null, brief: 'Work' }, origin, runId: 'run-4' },
      { kind: 'amend', task: 'task-1', patch: { budget: 20 }, origin, runId: 'run-4' },
      { kind: 'drop', task: 'task-1', why: 'No longer needed', origin, runId: 'run-4' },
      { kind: 'reorder', order: ['task-1'], origin, runId: 'run-4' },
      { kind: 'receipt', runId: 'run-3', recap: 'Finished', receipt: { kind: 'local-only' } },
    ]
    for (const [index, answer] of answers.entries()) {
      const input = join(box.state, `answer-${index}.json`)
      await writeFile(input, JSON.stringify(answer))
      const { stdout } = await exec(tsx, [bin, 'answer', '--file', input], { env: { ...process.env, ...env() } })
      expect(ControlFileSchema.parse(JSON.parse(await readFile(stdout.trim(), 'utf8')))).toEqual(answer)
    }
    expect(await files()).toHaveLength(answers.length)
  })

  it('refuses a recovery answer without the prompt id required by the schema', async () => {
    const input = join(box.state, 'answer.json')
    await writeFile(input, JSON.stringify({
      kind: 'recovery', runId: 'run-2', answers: 'prompt-2', outcome: { kind: 'recovered', commands: [] },
    }))
    const failed = await exec(tsx, [bin, 'answer', '--file', input], { env: { ...process.env, ...env() } }).then(
      () => null,
      (thrown: unknown) => thrown as { code?: number; stderr?: string },
    )
    expect(failed?.code).toBe(1)
    expect(failed?.stderr).toContain('record cannot be read')
    expect(await files()).toEqual([])
  })

  it('refuses a queue edit without the run id that scopes it', async () => {
    const input = join(box.state, 'queue-edit.json')
    await writeFile(input, JSON.stringify({
      kind: 'add',
      task: { id: 'task-1', budget: 10, minutes: 5, lock: null, brief: 'Work' },
      origin: { kind: 'human', via: 'cli' },
    }))
    const failed = await exec(tsx, [bin, 'answer', '--file', input], { env: { ...process.env, ...env() } }).then(
      () => null,
      (thrown: unknown) => thrown as { code?: number; stderr?: string },
    )
    expect(failed?.code).toBe(1)
    expect(failed?.stderr).toContain('record cannot be read')
    expect(await files()).toEqual([])
  })
})

describe('the control folder', () => {
  it('sits under an absolute XDG_STATE_HOME', () => {
    expect(controlDir('a', { XDG_STATE_HOME: '/s' }, '/h')).toBe('/s/positronic/a/control')
  })

  it('ignores a relative XDG_STATE_HOME, as XDG says', () => {
    expect(controlDir('a', { XDG_STATE_HOME: 's' }, '/h')).toBe('/h/.local/state/positronic/a/control')
    expect(controlDir('a', {}, '/h')).toBe('/h/.local/state/positronic/a/control')
  })
})

describe('the positronic command', () => {
  it('exits 0 and prints the path it wrote', async () => {
    const { stdout } = await exec(tsx, [bin, 'unground', '--run', 'run-9'], { env: { ...process.env, ...env() } })
    expect(stdout.trim().startsWith(dir())).toBe(true)
  })

  it('exits 2 on a verb it does not know', async () => {
    const failed = await exec(tsx, [bin, 'halt', '--run', 'run-9'], { env: { ...process.env, ...env() } }).then(
      () => null,
      (thrown: unknown) => thrown as { code?: number },
    )
    expect(failed?.code).toBe(USAGE)
  })
})
