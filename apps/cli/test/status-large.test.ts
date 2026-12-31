import { execFile } from 'node:child_process'
import { appendFile, mkdir, mkdtemp, open, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { build } from 'esbuild'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { defaultLocksRoot, machineLocks } from '@positronic/locks'
import { runClaimResource } from '../../daemon/src/claim.js'
import { questions, writeConfig } from '../src/install-config.js'

const exec = promisify(execFile)
const instance = 'status-fixture'
const live = 'run-59'
const mib = 1024 * 1024
let buildRoot: string
let home: string
let state: string
let env: NodeJS.ProcessEnv

beforeAll(async () => {
  buildRoot = await mkdtemp(join(tmpdir(), 'positronic-status-large-'))
  await build({
    entryPoints: [fileURLToPath(new URL('../src/bin.ts', import.meta.url))],
    outfile: join(buildRoot, 'positronic.mjs'), bundle: true, platform: 'node', format: 'esm', target: 'node24',
  })
}, 30_000)

beforeEach(async () => {
  home = await mkdtemp(join(buildRoot, 'instance-'))
  state = join(home, 'state', 'positronic', instance)
  const tools = join(home, 'bin')
  await mkdir(tools)
  for (const tool of ['herdr', 'gh', 'systemctl']) {
    await writeFile(join(tools, tool), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  }
  env = {
    HOME: home, XDG_STATE_HOME: join(home, 'state'), XDG_CONFIG_HOME: join(home, 'config'),
    XDG_DATA_HOME: join(home, 'data'), XDG_RUNTIME_DIR: join(home, 'runtime'),
    PATH: `${tools}${delimiter}${process.env.PATH ?? ''}`,
  }
  const answers = [instance, home, 'codex', '', '']
  const config = await questions(async () => answers.shift()!, home)
  await writeConfig(config)
})

afterEach(async () => {
  if (home) await rm(home, { recursive: true, force: true })
})

afterAll(async () => {
  if (buildRoot) await rm(buildRoot, { recursive: true, force: true })
})

function logPath(run: string) {
  return join(state, 'runs', run, 'log.jsonl')
}

function event(kind: string, at: number, fields = {}) {
  return JSON.stringify({ kind, at, id: 'event', ...fields }) + '\n'
}

async function createRun(run: string, at: number, ended: boolean, large = false) {
  await mkdir(join(state, 'runs', run), { recursive: true })
  const path = logPath(run)
  const log = await open(path, 'w')
  try {
    await log.writeFile(event('run.claimed', at, { runId: run, lane: 'night', title: 'Fixture night' }))
    if (run === 'run-00') {
      await log.writeFile(event('pool.budget_read', at, { pool: 'codex', reading: { shape: 'window', percent: 42 } }))
    }
    if (large) {
      const row = event('run.no_room', at, { task: 'fixture-row', detail: 'x'.repeat(4_000) })
      const block = row.repeat(Math.ceil(mib / row.length))
      for (let i = 0; i < 100; i++) await log.writeFile(block)
    }
    if (ended) await log.writeFile(event('run.ended', at, { outcome: 'completed' }))
    await log.writeFile(event('run.no_room', at, { task: 'fixture-row' }))
  } finally {
    await log.close()
  }
  await utimes(path, at / 1000, at / 1000)
}

const cli = (...args: string[]) => exec(process.execPath, [join(buildRoot, 'positronic.mjs'), ...args, '--folder', home], { env, timeout: 40_000 })

async function timed(label: string, ...args: string[]) {
  const preload = fileURLToPath(new URL('./fixtures/status-log-io.ts', import.meta.url))
  const start = performance.now()
  const { stdout, stderr } = await exec(process.execPath,
    ['--import', preload, join(buildRoot, 'positronic.mjs'), ...args, '--folder', home], { env, timeout: 40_000 })
  const elapsed = performance.now() - start
  const bytes = Number(stderr.trim())
  expect(stderr.trim()).toMatch(/^\d+$/)
  console.info(`${label}: ${elapsed.toFixed(0)} ms, ${bytes} log bytes`)
  return { stdout, bytes }
}

it('reuses unchanged run evidence in a new CLI process and refreshes it when a log changes', async () => {
  const now = Date.now()
  for (let i = 0; i < 60; i++) {
    const run = `run-${String(i).padStart(2, '0')}`
    await createRun(run, i === 59 ? now : now - (60 - i) * 86_400_000,
      i >= 16 && i !== 59, [0, 1, 58, 59].includes(i))
  }
  const claim = await machineLocks({ instance, root: defaultLocksRoot(env, home) })
    .acquire({ kind: 'resource', resource: runClaimResource(instance, live) }, { wait: 0 })
  if (claim.kind !== 'held') throw new Error('Could not take the fixture claim')
  try {
    const first = await timed('First status', 'status')
    const repeat = await timed('Repeat status', 'status')
    const json = await timed('Default JSON', 'status', '--json')
    expect(JSON.parse(json.stdout)).toMatchObject({ version: 2, run: { id: live } })
    expect(first.stdout).toContain('16 runs never ended')
    expect(first.stdout).toContain('pool codex — 42% stale')
    expect(first.bytes).toBeLessThan(410 * mib)
    expect(repeat.stdout).toBe(first.stdout)
    expect(repeat.bytes).toBeLessThan(2 * mib)
    const newestDead = logPath('run-15')
    await appendFile(newestDead, event('run.ended', now, { outcome: 'crashed' }))
    expect((await cli('status')).stdout).toContain('15 runs never ended')

    const cache = join(state, 'status-cache.json')
    expect((await stat(cache)).isFile()).toBe(true)
    await writeFile(cache, '{"logs":')
    expect((await cli('status')).stdout).toContain('pool codex — 42% stale')
  } finally {
    await claim.lock.release()
  }
}, 90_000)

it('ends only unheld, open logs with --all-dead and shows the command in status', async () => {
  const now = Date.now()
  await createRun('crashed-a', now, false)
  await createRun('crashed-b', now, false)
  await createRun('finished', now, true)
  await createRun(live, now, false)
  // The newest committed event crosses a read boundary. The final record is torn.
  const boundary = logPath('crashed-a')
  const lastWrite = now + 1
  await appendFile(boundary, event('run.no_room', lastWrite, { detail: 'é'.repeat(40_000) }) + '{"kind":"run.ended"')
  await utimes(boundary, now / 1000, now / 1000)
  const claim = await machineLocks({ instance, root: defaultLocksRoot(env, home) })
    .acquire({ kind: 'resource', resource: runClaimResource(instance, live) }, { wait: 0 })
  if (claim.kind !== 'held') throw new Error('Could not take the fixture claim')
  try {
    const before = await readFile(logPath(live), 'utf8')
    // End events imported from JSON may contain escaped characters.
    const closed = (await readFile(logPath('finished'), 'utf8')).replace('run.ended', 'run.end\\u0065d')
    await writeFile(logPath('finished'), closed)
    const status = await cli('status')
    const v3 = await cli('status', '--json', '--version', '3')
    expect(JSON.parse(v3.stdout)).toMatchObject({
      version: 3, unended: expect.arrayContaining([{ id: 'crashed-a', updatedAt: lastWrite }]),
    })
    const ended = await cli('run', 'end', '--all-dead')
    expect(status.stdout).toContain('positronic run end --all-dead --folder ')
    expect(ended.stdout).toMatch(/crashed-a ended as crashed/)
    expect(ended.stdout).toMatch(/crashed-b ended as crashed/)
    expect(await readFile(logPath(live), 'utf8')).toBe(before)
    expect(await readFile(logPath('finished'), 'utf8')).toBe(closed)
    expect((await cli('status')).stdout).not.toContain('never ended')
  } finally {
    await claim.lock.release()
  }
}, 30_000)

it('ends several named runs even when a named run is held', async () => {
  const now = Date.now()
  await createRun('named-a', now, false)
  await createRun('named-b', now, false)
  await createRun(live, now, false)
  const claim = await machineLocks({ instance, root: defaultLocksRoot(env, home) })
    .acquire({ kind: 'resource', resource: runClaimResource(instance, live) }, { wait: 0 })
  if (claim.kind !== 'held') throw new Error('Could not take the fixture claim')
  try {
    const before = await readFile(logPath(live), 'utf8')
    const result = await cli('run', 'end', 'named-a', live, 'named-b')
      .catch((failure: { stdout: string; stderr: string; code: number }) => failure)
    expect(result).toMatchObject({ code: 1, stderr: expect.stringContaining(`${live} is held by a live daemon`) })
    expect(result.stdout).toContain('named-a ended as crashed')
    expect(result.stdout).toContain('named-b ended as crashed')
    expect(await readFile(logPath(live), 'utf8')).toBe(before)
  } finally {
    await claim.lock.release()
  }
}, 30_000)
