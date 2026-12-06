import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { InstanceList, MachineInstance } from '@positronic/records'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { askCommand } from '../src/ask-command.js'

const reads = vi.hoisted(() => ({ snapshots: [] as InstanceList[] }))

vi.mock('../src/instance-list.js', () => ({
  readInstanceList: async () => reads.snapshots.length > 1 ? reads.snapshots.shift()! : reads.snapshots[0]!,
}))

vi.mock('../src/install-config.js', () => ({
  readConfig: async (folder: string) => ({ name: 'nova', session: 'nova', folder }),
}))

let root: string
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'positronic-ask-registry-')) })
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

const instance = async (name: string, from: string[]): Promise<MachineInstance> => {
  const folder = join(root, name)
  await mkdir(folder, { recursive: true })
  return { name, folder, session: name, socket: `/sockets/${name}.sock`, chatRole: name, asks: { from } }
}

const ask = async (...snapshots: InstanceList[]) => {
  reads.snapshots = snapshots
  const env = { HOME: root, XDG_STATE_HOME: join(root, 'state') }
  return await askCommand('ask', ['--folder', join(root, 'nova'), '--to', 'orbit', '--message', 'Which build passed?'], root, env)
}

const expectNoAskFiles = async () => {
  for (const name of ['nova', 'orbit']) {
    for (const folder of ['inbox', 'work/asks']) {
      await expect(readdir(join(root, 'state/positronic', name, folder))).rejects.toMatchObject({ code: 'ENOENT' })
    }
  }
}

test('an ask is refused when the target revokes the asker before delivery', async () => {
  const nova = await instance('nova', [])
  const result = await ask(
    { instances: [nova, await instance('orbit', ['nova'])] },
    { instances: [nova, await instance('orbit', [])] },
  )

  expect(result).toMatchObject({ code: 1, stderr: expect.stringContaining('ask refused by asks.from: nova may not ask orbit') })
  await expectNoAskFiles()
})

test('an ask to a target registered after the first read is checked against that entry', async () => {
  const nova = await instance('nova', [])
  const result = await ask(
    { instances: [nova] },
    { instances: [nova, await instance('orbit', [])] },
  )

  expect(result).toMatchObject({ code: 1, stderr: expect.stringContaining('ask refused by asks.from: nova may not ask orbit') })
  await expectNoAskFiles()
})
