import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { afterEach, beforeEach } from 'vitest'

/** A fresh lock root per test, removed after it. */
export const useRoot = (): { readonly root: string } => {
  const box = { root: '' }
  beforeEach(async () => {
    box.root = await mkdtemp(join(tmpdir(), 'positronic-locks-'))
  })
  afterEach(async () => {
    await rm(box.root, { recursive: true, force: true })
  })
  return box
}

/** The pid of a process that has already exited. */
export const deadPid = (): number => {
  const child = spawnSync(process.execPath, ['-e', ''])
  if (child.pid === undefined) throw new Error('no child spawned')
  return child.pid
}

/** This process's start, as the package reads it. */
export const ownStarted = (): number => Math.round(Date.now() - process.uptime() * 1000)

/** A lock record written by hand, as another engine would leave it. */
export const handRecord = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  kind: 'resource',
  resource: 'gpu',
  format: 1,
  token: randomUUID(),
  pid: process.pid,
  started: ownStarted(),
  instance: 'elsewhere',
  acquired: 1,
  heartbeat: 1,
  ...over,
})

export const writeLock = async (path: string, body: unknown): Promise<void> => {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, typeof body === 'string' ? body : JSON.stringify(body))
}
