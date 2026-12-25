import { readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

import { paneId } from '@positronic/deciding'
import type { PaneId } from '@positronic/deciding'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { RETRY_MS, hostFleet, hostStore } from '../src/index.js'
import { localHost, sshHost } from './fixtures.js'
import { finish, loopback, start } from './loopback.js'
import type { Loopback } from './loopback.js'

let world: Loopback
let pane: PaneId
beforeEach(async () => {
  world = await loopback({ hosts: [localHost(), sshHost({ maxAgents: 1 })] })
  pane = paneId((await start(world, 'row-one')).runner)
})
afterEach(async () => { await world.cleanup() })

const see = () => world.fleet.runtime.observePane(pane, 'row-one')
const landed = () => join(world.state, 'sentinels', 'row-one.json')
const minutes = (count: number) => { world.clock.now += count * 60_000 }
const closePane = () => world.ssh(world.hosts[1]!, `herdr --session sample pane close p1`)

describe('liveness', () => {
  it('sees an agent at work', async () => {
    expect(await see()).toEqual({ kind: 'open', screen: 'working', working: false })
    expect(existsSync(landed())).toBe(false)
  })

  it('says which rows work in a checkout on another machine', async () => {
    expect(await world.fleet.isElsewhere('row-one')).toBe(true)
    expect(await world.fleet.isElsewhere('row-never-placed')).toBe(false)
    expect((await start(world, 'row-here')).host).toBe('here')
    expect(await world.fleet.isElsewhere('row-here')).toBe(false)
  })

  it('has the sentinel here by the time it reports a finished agent\'s pane gone', async () => {
    await finish(world, 'row-one')
    closePane()
    expect(await see()).toEqual({ kind: 'closed' })
    expect(JSON.parse(await readFile(landed(), 'utf8'))).toMatchObject({ task: 'row-one', status: 'done' })
  })

  it('reads a pane that is gone with no sentinel as dead', async () => {
    closePane()
    expect(await see()).toEqual({ kind: 'closed' })
    expect(existsSync(landed())).toBe(false)
  })

  it('reads an unreachable host as unknown inside the grace, and leaves its work alone', async () => {
    const cwd = (await world.herdr()).panes['p1']!.cwd
    await world.down(true)
    expect(await see()).toEqual({ kind: 'unknown' })
    expect(await world.fleet.isUnknown('row-one')).toBe(true)
    minutes(14)
    expect(await see()).toEqual({ kind: 'unknown' })
    expect(existsSync(join(cwd, 'README.md'))).toBe(true)
    expect(Object.keys((await world.herdr()).panes)).toEqual(['p1'])
  })

  it('forgets the silence once the host answers again', async () => {
    await world.down(true)
    await see()
    await world.down(false)
    world.clock.now += RETRY_MS
    expect(await see()).toMatchObject({ kind: 'open' })
    expect(await world.fleet.isUnknown('row-one')).toBe(false)
    minutes(60)
    await world.down(true)
    expect(await see()).toEqual({ kind: 'unknown' })
  })

  it('counts the agent as lost past the grace, keeps the checkout and closes the pane when the host returns', async () => {
    const cwd = (await world.herdr()).panes['p1']!.cwd
    await world.down(true)
    await see()
    minutes(15)
    expect(await see()).toEqual({ kind: 'closed' })
    await expect(world.fleet.runtime.closeWorkspace('row-one', pane)).rejects.toThrow('unreachable')
    await world.down(false)
    world.clock.now += RETRY_MS
    await world.fleet.retryStops()
    expect((await world.herdr()).panes).toEqual({})
    expect(existsSync(join(cwd, 'README.md'))).toBe(true)
    expect((await hostStore(world.state).read('row-one'))).toMatchObject({ ended: true, stopPending: false })
  })

})

describe('a lost or silent host', () => {
  it('still closes the lost pane after the row has started again on this machine', async () => {
    await world.down(true)
    await see()
    minutes(15)
    await see()
    world.memory.localMiB = 64_000
    expect((await start(world, 'row-one')).host).toBe('here')
    await world.down(false)
    const next = world.row('row-two', { pin: 'second' })
    expect(await world.fleet.wouldPlace(next)).toMatchObject({ kind: 'wait' })
    expect(await world.fleet.place(next)).toMatchObject({ kind: 'wait' })
    world.clock.now += RETRY_MS
    await world.fleet.retryStops()
    expect(await world.fleet.place(next)).toMatchObject({ kind: 'place', host: 'second' })
    expect((await world.herdr()).panes).toEqual({})
    expect(world.local.agents.has('row-one')).toBe(true)
  })

  it('keeps the grace clock across a daemon restart', async () => {
    await world.down(true)
    await see()
    minutes(15)
    const restarted = hostFleet(world.options)
    expect(await restarted.runtime.observePane(pane, 'row-one')).toEqual({ kind: 'closed' })
  })

  it('does not ask a silent host again at once', async () => {
    await world.down(true)
    await see()
    await world.down(false)
    expect(await see()).toEqual({ kind: 'unknown' })
  })

  it('keeps a start that got no answer with its host, so it cannot run twice', async () => {
    await world.down(true)
    world.memory.localMiB = 64_000
    expect(await world.fleet.place(world.row('row-one'))).toMatchObject({ kind: 'wait', why: expect.stringContaining('second') })
  })
})

describe('sentinel home', () => {
  it('copies the remote file, brings the pushed work and rewrites the checkout\'s paths', async () => {
    const prompt = (await world.herdr()).prompts[0]!.text
    const checkout = /another host, in (\S+)\. These/.exec(prompt)![1]!
    await finish(world, 'row-one', JSON.stringify({ task: 'row-one', produced: [{ path: `${checkout}/done.txt` }] }))
    await see()
    expect(JSON.parse(await readFile(landed(), 'utf8')).produced[0].path).toBe(`${world.checkout}/done.txt`)
    expect(await readFile(join(world.checkout, 'done.txt'), 'utf8')).toBe('row-one\n')
  })

  it('leaves a changed local checkout where it is', async () => {
    await writeFile(join(world.checkout, 'README.md'), 'my own edit\n')
    await finish(world, 'row-one')
    await see()
    expect(existsSync(landed())).toBe(true)
    expect(existsSync(join(world.checkout, 'done.txt'))).toBe(false)
    expect(await readFile(join(world.checkout, 'README.md'), 'utf8')).toBe('my own edit\n')
  })

  it('waits for a file that does not parse to read the same twice, then copies it for the usual refusal', async () => {
    await finish(world, 'row-one', '{"task": "row-')
    await see()
    expect(existsSync(landed())).toBe(false)
    await see()
    expect(await readFile(landed(), 'utf8')).toBe('{"task": "row-')
  })

  it('copies a corrected file over a refused one', async () => {
    const { path } = await finish(world, 'row-one', '{}')
    await see()
    await writeFile(path, '{"task":"row-one"}')
    await see()
    expect(await readFile(landed(), 'utf8')).toBe('{"task":"row-one"}')
  })
})
