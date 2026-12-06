/**
 * Conflict row O: everything against the disk. A disk gate holds rows that
 * declare large output when free space is under a set floor (proposal 007,
 * row O). The daemon reads the row from a control file (the input a person
 * writes), checks free space before it starts the row, and leaves every other
 * row alone. The free-space figures below are injected probe readings: no test
 * fills or probes a real disk. `ENOSPC` retry of failed writes is not built yet.
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { questions, writeConfig } from '../../../../apps/cli/src/install-config.js'
import { MIN_FREE_DISK_BYTES } from '../../../../apps/cli/src/machine-guards.js'
import { boot } from '../../../../apps/daemon/src/main.js'
import { instant } from '../../../../packages/deciding/src/index.js'
import type { IntegrationAdapter } from '../../../../packages/deciding/src/integration-adapter.js'
import { machineLocks } from '../../../../packages/locks/src/index.js'

const startsOf = (decision: { commands: readonly { kind: string; task?: unknown }[] }): string[] =>
  decision.commands.filter((command) => command.kind === 'start-task').map((command) => String(command.task)).sort()

/** A daemon session on a scratch instance, its disk probe injected and its panes faked. */
async function daemon(options: { readonly seats?: number } = {}) {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-conflict-o-'))
  const home = join(scratch, 'home')
  const folder = join(scratch, 'instance')
  const state = join(scratch, 'state')
  const control = join(state, 'positronic', 'nova', 'control')
  await mkdir(home)
  await mkdir(folder)
  await mkdir(control, { recursive: true })
  const answers = ['nova', folder, 'codex', '', '']
  const config = await questions(async () => answers.shift()!, home)
  config.lanes.push({ name: 'night', at: '23:00', until: '08:00', on: true })
  await writeConfig(config)

  const probe = { freeBytes: MIN_FREE_DISK_BYTES - 1n, fail: false, paths: [] as string[] } // injected probe reading
  const started: string[] = []
  const adapter: IntegrationAdapter = {
    async start(request) { started.push(request.name ?? ''); return { runner: `fake:${request.name}` } },
    readiness: () => ({ kind: 'ready' }),
    usage: () => null,
  }
  const seats = options.seats === undefined ? {} : {
    scheduled: { title: 'disk-run', deadline: instant(Date.now() + 86_400_000), concurrency: options.seats, claimLane: 'night', poolCaps: { claude: options.seats, codex: options.seats } },
  }
  const session = await boot(
    ['--config', folder, '--lane', 'night', '--run', 'disk-run'],
    { HOME: home, XDG_STATE_HOME: state },
    {
      locks: machineLocks({ instance: 'nova', root: join(state, 'positronic', 'machine', 'locks') }),
      ...seats,
      taskAdapters: { claude: adapter, codex: adapter },
      sendPrompt: async () => undefined,
      observePane: async () => ({ kind: 'open', screen: 'working on the task' }),
      measureDisk: async (path) => {
        probe.paths.push(path)
        if (probe.fail) throw new Error('statfs failed (injected)')
        return probe.freeBytes
      },
    },
  )
  const claim = (await session.log.events()).find((event) => event.kind === 'run.claimed')
  const began = await session.log.append({ kind: 'run.started', at: session.now, origin: { kind: 'schedule' }, causedBy: claim?.id ?? null, deadline: null })
  await session.log.append({ kind: 'phase.entered', at: session.now, origin: { kind: 'schedule' }, causedBy: began.id, phase: 'armed', from: 'idle' })
  /** The control file a person's queue edit becomes. */
  const add = (id: string, largeOutput: boolean, cwd = folder) => writeFile(join(control, `${id}.json`), JSON.stringify({
    kind: 'add',
    runId: 'disk-run',
    task: { id, budget: 1, minutes: 5, lock: null, cwd, brief: `Work on ${id}.`, ...(largeOutput ? { largeOutput: true } : {}) },
    origin: { kind: 'human', via: 'cli' },
  }))
  /** Another control file: an amend or a drop of a queued row. */
  const edit = (name: string, body: object) => writeFile(join(control, `${name}.json`), JSON.stringify({ ...body, runId: 'disk-run', origin: { kind: 'human', via: 'cli' } }))
  return { session, folder, probe, started, add, edit, close: async () => { await session.close(); await rm(scratch, { recursive: true, force: true }) } }
}

const holdsOf = async (session: Awaited<ReturnType<typeof daemon>>['session']) =>
  (await session.log.events()).flatMap((event) => event.kind === 'task.held' ? [[String(event.task), event.why]] : [])

describe('O: free space', () => {
  it('O: a row that declares large output is held while free space is under the floor', async () => {
    const day = await daemon({ seats: 3 })
    try {
      await day.add('a-film', true)
      await mkdir(join(day.folder, 'plain-cwd'))
      await day.add('b-plain', false, join(day.folder, 'plain-cwd'))
      await day.session.readInputs()

      // Under the floor: the large-output row waits and the ordinary row starts.
      const held = await day.session.nextDecision()
      expect(startsOf(held)).toEqual(['b-plain'])
      expect(await day.session.dispatch(held)).toBe('dispatched')
      expect(day.started).toEqual(['b-plain'])
      expect(await holdsOf(day.session)).toEqual([['a-film', 'disk-low']])
      // Only the large-output row was measured, at its own cwd; the ordinary row's cwd never was.
      expect(day.probe.paths.length).toBeGreaterThan(0)
      expect(day.probe.paths.every((path) => path === day.folder)).toBe(true)

      // Space recovers to exactly the floor: the same row is admitted and starts.
      day.probe.freeBytes = MIN_FREE_DISK_BYTES
      const admitted = await day.session.nextDecision()
      expect(startsOf(admitted)).toEqual(['a-film'])
      expect(await day.session.dispatch(admitted)).toBe('dispatched')
      expect(day.started).toEqual(['b-plain', 'a-film'])
      expect((await day.session.log.events()).filter((event) => event.kind === 'task.unheld')).toHaveLength(1)
    } finally { await day.close() }
  }, 30_000)

  it('O: a held large-output row takes no seat from an ordinary row on a one-seat lane', async () => {
    const day = await daemon()
    try {
      await day.add('a-film', true) // first in the queue, so it would take the only seat
      await day.add('b-plain', false)
      await day.session.readInputs()

      const decision = await day.session.nextDecision()
      expect(startsOf(decision)).toEqual(['b-plain'])
      expect(await day.session.dispatch(decision)).toBe('dispatched')
      expect(day.started).toEqual(['b-plain'])
    } finally { await day.close() }
  }, 30_000)

  it('O: a row is held, not started, while the disk probe fails', async () => {
    const day = await daemon({ seats: 3 })
    try {
      await day.add('a-film', true)
      await day.session.readInputs()
      day.probe.fail = true // the injected probe throws: the row waits instead of assuming room
      expect(startsOf(await day.session.nextDecision())).toEqual([])
      expect(await holdsOf(day.session)).toEqual([['a-film', 'disk-unreadable']])
    } finally { await day.close() }
  }, 30_000)

})

describe('O: a held row and the run around it', () => {
  it('O: a run whose only waiting row is held for disk stays open and starts it when space returns', async () => {
    const day = await daemon({ seats: 3 })
    try {
      await day.add('a-film', true)
      await day.session.readInputs()
      for (let tick = 0; tick < 3; tick += 1) {
        const decision = await day.session.nextDecision()
        expect(decision.commands).toEqual([])
        expect(decision.phase).not.toBe('idle') // the run is not ended while its only row waits on the disk
      }
      day.probe.freeBytes = MIN_FREE_DISK_BYTES
      const admitted = await day.session.nextDecision()
      expect(startsOf(admitted)).toEqual(['a-film'])
      expect(await day.session.dispatch(admitted)).toBe('dispatched')
      expect(day.started).toEqual(['a-film'])
    } finally { await day.close() }
  }, 30_000)

  it('O: an amend can mark a queued row as large output, and dropping a held row releases its hold', async () => {
    const day = await daemon({ seats: 3 })
    try {
      await day.add('a-film', false)
      await day.session.readInputs()
      await day.edit('amend-film', { kind: 'amend', task: 'a-film', patch: { largeOutput: true } })
      await day.session.readInputs()
      await day.session.nextDecision()
      expect(await holdsOf(day.session)).toEqual([['a-film', 'disk-low']])

      await day.edit('drop-film', { kind: 'drop', task: 'a-film', why: 'not needed' })
      await day.session.readInputs()
      await day.session.nextDecision()
      expect((await day.session.log.events()).filter((event) => event.kind === 'task.unheld')).toHaveLength(1)
    } finally { await day.close() }
  }, 30_000)

  it('O: clearing largeOutput on a held row releases it and it starts', async () => {
    const day = await daemon({ seats: 3 })
    try {
      await day.add('a-film', true)
      await day.session.readInputs()
      await day.session.nextDecision()
      expect(await holdsOf(day.session)).toEqual([['a-film', 'disk-low']])

      await day.edit('clear-film', { kind: 'amend', task: 'a-film', patch: { largeOutput: false } })
      await day.session.readInputs()
      const decision = await day.session.nextDecision() // space is still low, but the row no longer declares large output
      expect(startsOf(decision)).toEqual(['a-film'])
    } finally { await day.close() }
  }, 30_000)

  it('O: once the run is reporting the gate stops probing and logging', async () => {
    const day = await daemon({ seats: 3 })
    try {
      await day.add('a-film', true)
      await day.session.readInputs()
      await day.session.nextDecision()
      const last = (await day.session.log.events()).at(-1)
      await day.session.log.append({ kind: 'phase.entered', at: day.session.now, origin: { kind: 'schedule' }, causedBy: last?.id ?? null, phase: 'reporting', from: 'armed' })
      const probes = day.probe.paths.length
      day.probe.freeBytes = MIN_FREE_DISK_BYTES
      await day.session.nextDecision()
      expect(day.probe.paths.length).toBe(probes)
      expect((await day.session.log.events()).filter((event) => event.kind === 'task.unheld')).toEqual([])
    } finally { await day.close() }
  }, 30_000)

  it.todo('O: a write that fails with ENOSPC is held and retried, not lost — not built yet')
})
