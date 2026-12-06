/**
 * Acceptance: two concurrent writers to one record never share a temporary
 * file.
 */

import { spawn } from 'node:child_process'
import * as fs from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { build } from 'esbuild'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { draftFor, repository } from '../src/index.js'
import { useRoot } from './helpers.js'
import { sentinel } from './sentinel.js'

/** Every path opened for writing, so the drafts can be counted. */
const opened = vi.hoisted(() => [] as string[])
const renameFault = vi.hoisted(() => ({ active: false }))

vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>()
  return {
    ...actual,
    open: (path: string, flags?: string) => {
      if (flags === 'wx') opened.push(path)
      return actual.open(path, flags)
    },
    rename: (...args: Parameters<typeof actual.rename>) => {
      if (renameFault.active) return Promise.reject(new Error('simulated interruption before rename'))
      return actual.rename(...args)
    },
  }
})

const HERE = dirname(fileURLToPath(import.meta.url))
const box = useRoot()
const sentinels = repository('sentinel')

afterEach(() => {
  opened.length = 0
  renameFault.active = false
})

describe('two writers in one process', () => {
  it('give every write its own draft, and leave one whole record', async () => {
    const path = join(box.root, 'sentinel.json')
    const writers = ['alpha', 'beta'].flatMap((who) =>
      Array.from({ length: 32 }, (_, i) => sentinels.write(path, sentinel(`${who} ${String(i)}`))),
    )

    await Promise.all(writers)

    expect(opened).toHaveLength(64)
    expect(new Set(opened).size).toBe(64)
    for (const draft of opened) expect(dirname(draft)).toBe(box.root)
    expect(await fs.readdir(box.root)).toEqual(['sentinel.json'])
    expect((await sentinels.read(path))?.outcome).toMatch(/^(alpha|beta) \d+$/)
  })

  it('names each draft for its own process', () => {
    const path = join(box.root, 'sentinel.json')

    expect(draftFor(path)).toContain(`.sentinel.json.${String(process.pid)}-`)
    expect(draftFor(path)).not.toBe(draftFor(path))
  })

  it('keeps the old record and removes the draft when a write stops before rename', async () => {
    const path = join(box.root, 'interrupted.json')
    const before = sentinel('before')
    await sentinels.write(path, before)
    const original = await fs.readFile(path, 'utf8')
    renameFault.active = true

    await expect(sentinels.write(path, sentinel('after'))).rejects.toThrow(
      'simulated interruption before rename',
    )

    expect(await fs.readFile(path, 'utf8')).toBe(original)
    expect(await fs.readdir(box.root)).toEqual(['interrupted.json'])
  })
})

const run = (args: readonly string[]): Promise<number | null> =>
  new Promise((done, fail) => {
    const child = spawn(process.execPath, args, { stdio: ['ignore', 'ignore', 'inherit'] })
    child.on('error', fail)
    child.on('exit', (code) => done(code))
  })

describe('two writers in two processes', () => {
  // Full-suite work can contend with other fixture-heavy files, so allow the writers to finish under load.
  it('both finish every write, and a reader never sees half a record', { timeout: 60_000 }, async () => {
    const writer = join(box.root, 'writer.mjs')
    await build({
      entryPoints: [resolve(HERE, 'fixtures', 'writer.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node22',
      outfile: writer,
      logLevel: 'silent',
    })
    const records = join(box.root, 'records')
    await fs.mkdir(records)
    const path = join(records, 'sentinel.json')
    await sentinels.write(path, sentinel('seed'))
    const startAt = String(Date.now() + 1_000)

    let finished = false
    const writers = Promise.all(['alpha', 'beta'].map((who) => run([writer, path, who, '200', startAt])))
    void writers.finally(() => {
      finished = true
    })
    let reads = 0
    while (!finished) {
      expect((await sentinels.read(path))?.task).toBe('task-016-repository')
      reads += 1
    }

    expect(await writers).toEqual([0, 0])
    expect(reads).toBeGreaterThan(0)
    expect(await fs.readdir(records)).toEqual(['sentinel.json'])
    expect((await sentinels.read(path))?.outcome).toMatch(/^(alpha|beta) 199$/)
  })
})
