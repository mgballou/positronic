import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { RecordRefused } from '@positronic/runtime'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { create } = vi.hoisted(() => ({ create: vi.fn() }))

vi.mock('@positronic/runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@positronic/runtime')>()
  return {
    ...actual,
    repository: (kind: Parameters<typeof actual.repository>[0]) => ({
      ...actual.repository(kind),
      create,
    }),
  }
})

import { REFUSED, USAGE, WRITTEN, controlDir, run, usage } from '../src/control.js'

const box = { state: '' }

beforeEach(async () => {
  box.state = await mkdtemp(join(tmpdir(), 'positronic-control-depth-'))
  create.mockReset()
  create.mockResolvedValue(true)
})

afterEach(async () => {
  await rm(box.state, { recursive: true, force: true })
})

const env = (): Record<string, string> => ({ XDG_STATE_HOME: box.state, POSITRONIC_INSTANCE: 'day-job' })
const dir = (): string => join(box.state, 'positronic', 'day-job', 'control')
const files = async (): Promise<string[]> => readdir(dir()).catch(() => [])

describe('control command depth', () => {
  it('prints help without writing a control file', async () => {
    const result = await run(['--help'], env())

    expect(result).toEqual({ code: WRITTEN, stdout: `${usage()}\n`, stderr: '' })
    expect(await files()).toEqual([])
  })

  it.each([
    [[], 'name a verb'],
    [['hold', '--run', 'r'], 'hold is not a verb'],
    [['stop', 'now', '--run', 'r'], 'unexpected argument now'],
    [['stop'], '--run is required'],
    [['stop', '--run'], "Option '--run <value>' argument missing"],
    [
      ['stop', '--run', 'r', '--lane', 'noon'],
      '--lane is only for override-week and restore-week-cap',
    ],
    [['stop', '--run', 'r', '--instance', '../other'], '../other is not a plain instance name'],
  ] as const)('prints the complete usage refusal for %j', async (argv, reason) => {
    const result = await run(argv, env())

    expect(result).toEqual({ code: USAGE, stdout: '', stderr: `positronic: ${reason}\n${usage()}\n` })
    expect(await files()).toEqual([])
  })

  it('prints the missing-instance usage refusal exactly', async () => {
    const result = await run(['stop', '--run', 'r'], { XDG_STATE_HOME: box.state })

    expect(result).toEqual({
      code: USAGE,
      stdout: '',
      stderr: `positronic: name the instance with --instance or POSITRONIC_INSTANCE\n${usage()}\n`,
    })
    expect(await files()).toEqual([])
  })

  it('reports when the runtime says the target file already exists', async () => {
    create.mockResolvedValue(false)
    const result = await run(['stop', '--run', 'r'], env(), () => 123)
    const path = create.mock.calls[0]?.[0]

    expect(path).toMatch(new RegExp(`^${dir()}/123-stop-\\d+-[\\da-f]{8}\\.json$`))
    expect(result).toEqual({ code: REFUSED, stdout: '', stderr: `${path}: a file is already there\n` })
    expect(await files()).toEqual([])
  })

  it('prints a RecordRefused message on stderr without a stack trace', async () => {
    const path = join(dir(), 'refused.json')
    create.mockRejectedValue(new RecordRefused(path, 'bad record'))

    const result = await run(['stop', '--run', 'r'], env(), () => 1)

    expect(result).toEqual({ code: REFUSED, stdout: '', stderr: `${path}: record refused before writing: bad record\n` })
    expect(await files()).toEqual([])
  })

  it('formats an unexpected non-Error write failure on stderr', async () => {
    create.mockRejectedValue('disk unavailable')

    const result = await run(['stop', '--run', 'r'], env(), () => 1)
    const path = create.mock.calls[0]?.[0]

    expect(result).toEqual({ code: REFUSED, stdout: '', stderr: `${path}: not written: disk unavailable\n` })
    expect(await files()).toEqual([])
  })

  it('formats an unexpected Error write failure on stderr', async () => {
    create.mockRejectedValue(new Error('permission denied'))

    const result = await run(['stop', '--run', 'r'], env(), () => 1)
    const path = create.mock.calls[0]?.[0]

    expect(result).toEqual({ code: REFUSED, stdout: '', stderr: `${path}: not written: permission denied\n` })
    expect(await files()).toEqual([])
  })
})

describe('controlDir overrides', () => {
  it('uses an absolute XDG_STATE_HOME and falls back for relative or unset values', () => {
    expect(controlDir('a', { XDG_STATE_HOME: '/state' }, '/home/person')).toBe('/state/positronic/a/control')
    expect(controlDir('a', { XDG_STATE_HOME: 'relative' }, '/home/person')).toBe(
      '/home/person/.local/state/positronic/a/control',
    )
    expect(controlDir('a', {}, '/home/person')).toBe('/home/person/.local/state/positronic/a/control')
  })
})
