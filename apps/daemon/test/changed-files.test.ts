import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, it, vi } from 'vitest'

import { sweep } from '../src/changed-files.js'

it('measures recent file contents and skips dependencies, links and run state', async ({ onTestFinished }) => {
  const root = await mkdtemp(join(tmpdir(), 'row-files-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const folder = join(root, 'work')
  const state = join(root, 'state')
  await mkdir(state)
  for (const dir of ['src', '.git', 'node_modules']) {
    await mkdir(join(folder, dir), { recursive: true })
    await writeFile(join(folder, dir, 'file'), 'first')
  }
  await symlink(state, join(folder, 'link'))
  await writeFile(join(state, 'log'), 'event')
  const old = join(folder, 'old')
  await writeFile(old, 'old')
  await utimes(old, 1, 1)
  const now = Date.now() + 1000
  const future = join(folder, 'future')
  await writeFile(future, 'future')
  await utimes(future, now / 1000 + 60, now / 1000 + 60)
  const read = () => sweep(folder, { since: 2000, now }, state)
  const first = await read()
  expect(first.diff).toEqual([{ path: join('src', 'file'), hash: expect.any(String) }])
  const file = join(folder, 'src', 'file')
  await writeFile(file, 'other')
  expect((await read()).diff).not.toEqual(first.diff)
  await writeFile(file, 'first')
  expect((await read()).diff).toEqual(first.diff)
  expect((await sweep(root, { since: 0, now: Date.now() }, state)).diff).toEqual([])
  const nested = join(state, 'nested')
  await mkdir(nested)
  await writeFile(join(nested, 'work.ts'), 'state')
  expect((await sweep(nested, { since: 0, now: Date.now() })).diff).toHaveLength(1)
  expect((await sweep(nested, { since: 0, now: Date.now() }, state)).diff).toEqual([])
  expect((await sweep(join(folder, 'link'), { since: 0, now: Date.now() }, state)).diff).toEqual([])
})

it('samples the local tip under the same deadline as file reads', async ({ onTestFinished }) => {
  const root = await mkdtemp(join(tmpdir(), 'row-tip-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, '.git'))
  const git = join(root, 'git')
  await writeFile(git, '#!/bin/sh\necho "10 abc"\n', { mode: 0o755 })
  vi.stubEnv('HOME', root)
  vi.stubEnv('PATH', root)
  onTestFinished(() => { vi.unstubAllEnvs() })
  expect((await sweep(root, { since: 9000, now: 10000 })).commits).toEqual(['abc'])
  expect((await sweep(root, { since: 11000, now: 12000 })).commits).toEqual([])
  expect((await sweep(root, { since: 0, now: 9999 })).commits).toEqual([])
  await writeFile(git, '#!/bin/sh\nexec /bin/sleep 10\n')
  const started = performance.now()
  expect((await sweep(root, { since: 0, now: Date.now() })).commits).toEqual([])
  expect(performance.now() - started).toBeLessThan(1750)
}, 3000)
