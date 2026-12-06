/**
 * Acceptance: two engines on one repo complete without overlapping holds.
 */

import { spawn } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { build } from 'esbuild'
import { describe, expect, it } from 'vitest'

import { machineLocks } from '../src/index.js'
import { useRoot } from './helpers.js'
import { isUptimeRefusal } from './uptime-refusal.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const box = useRoot()

describe('two engines in one process', () => {
  it('refuses the second while the first holds the repo, then hands it over', async () => {
    const repo = join(box.root, 'checkout')
    await mkdir(repo)
    const alpha = machineLocks({ root: box.root, instance: 'alpha' })
    const beta = machineLocks({ root: box.root, instance: 'beta' })

    const first = await alpha.acquire({ kind: 'repo', repo })
    if (first.kind !== 'held') throw new Error('alpha never took it')
    const refused = await beta.acquire({ kind: 'repo', repo })
    expect(refused.kind).toBe('busy')
    if (refused.kind === 'busy') expect(refused.holder.instance).toBe('alpha')

    expect(await first.lock.release()).toBe('released')
    const second = await beta.acquire({ kind: 'repo', repo })
    expect(second.kind).toBe('held')
  })

  it('lets a waiting engine in the moment the holder releases', async () => {
    const repo = join(box.root, 'checkout')
    const alpha = machineLocks({ root: box.root, instance: 'alpha' })
    const beta = machineLocks({ root: box.root, instance: 'beta' })
    const first = await alpha.acquire({ kind: 'repo', repo })
    if (first.kind !== 'held') throw new Error('alpha never took it')

    setTimeout(() => void first.lock.release(), 40)
    const second = await beta.acquire({ kind: 'repo', repo }, { wait: 5_000, poll: 5 })

    expect(second.kind).toBe('held')
    expect(await alpha.holders({ kind: 'repo', repo })).toHaveLength(1)
  })
})

describe('sandbox uptime refusal detection', () => {
  it('recognizes only EPERM from the uptime syscall', () => {
    expect(isUptimeRefusal(Object.assign(new Error('operation not permitted'), {
      code: 'EPERM',
      syscall: 'uptime',
    }))).toBe(true)
    expect(isUptimeRefusal(Object.assign(new Error('operation not permitted'), {
      code: 'EPERM',
      syscall: 'open',
    }))).toBe(false)
    expect(isUptimeRefusal(Object.assign(new Error('operation not permitted'), {
      code: 'EACCES',
      syscall: 'uptime',
    }))).toBe(false)
  })
})

const run = (args: readonly string[]): Promise<number | null> =>
  new Promise((done, fail) => {
    const child = spawn(process.execPath, args, { stdio: ['ignore', 'ignore', 'inherit'] })
    child.on('error', fail)
    child.on('exit', (code) => done(code))
  })

/** Each `start` is followed by its own `end`: no two holds overlap. */
const holds = (log: string): readonly string[] => {
  const lines = log.trim().split('\n')
  const order: string[] = []
  for (let i = 0; i < lines.length; i += 2) {
    const [start, end] = [lines[i], lines[i + 1]]
    const who = start?.replace(/^start /, '')
    expect(start).toBe(`start ${String(who)}`)
    expect(end).toBe(`end ${String(who)}`)
    order.push(String(who))
  }
  return order
}

describe('two engines in two processes', () => {
  it('serialize repo holds across two processes', { timeout: 60_000 }, async ({ skip }) => {
    const engine = join(box.root, 'engine.mjs')
    await build({
      entryPoints: [resolve(HERE, 'fixtures', 'engine.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node22',
      outfile: engine,
      logLevel: 'silent',
    })
    const repo = join(box.root, 'checkout')
    await mkdir(repo)
    const log = join(box.root, 'holds.log')
    await writeFile(log, '')
    const startAt = String(Date.now() + 5_000)
    const locks = join(box.root, 'locks')
    const engines = ['alpha', 'beta'].map((who) => run([engine, locks, repo, who, log, '4', startAt]))

    const exits = await Promise.all(engines)
    if (exits.includes(77)) skip('sandbox refused the uptime syscall with EPERM')
    expect(exits).toEqual([0, 0])
    const order = holds(await readFile(log, 'utf8'))
    expect(order.filter((w) => w === 'alpha')).toHaveLength(4)
    expect(order.filter((w) => w === 'beta')).toHaveLength(4)
  })
})
