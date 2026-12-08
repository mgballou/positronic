/**
 * **A queue edit or a planner row that can never start is refused.**
 *
 * Control files go in through the real CLI entry (`positronic answer --file`,
 * `run` in `apps/cli/src/control.ts`) and the real daemon `boot` over real files
 * in a scratch HOME and XDG state folder. Planner rows go through
 * `WeeklyController.tick`.
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { instant, taskId } from '../../../packages/deciding/src/index.js'
import type { ScheduledRow } from '../../../packages/records/src/index.js'
import { machineLocks } from '../../../packages/locks/src/index.js'
import { run as control } from '../../cli/src/control.js'
import { questions, writeConfig } from '../../cli/src/install-config.js'
import { queueCheck } from '../../cli/src/queue-command.js'
import { boot } from '../src/main.js'
import type { DaemonSession } from '../src/main.js'
import { row, simulation } from './fixtures/weekly.js'

const after = (...tasks: string[]) => ({ kind: 'after' as const, tasks })
const marker = (writer: string) => ({ kind: 'file-exists' as const, glob: `var/liveness/${writer}.json` })
const cycle = (...ring: string[]) => `waits in a cycle (${ring.join(' -> ')}), so it can never start`
const dead = (writer: string) => `waits on var/liveness/${writer}.json, which no row writes`

const writeMarker = async (folder: string, writer: string): Promise<void> => {
  await mkdir(join(folder, 'var', 'liveness'), { recursive: true })
  await writeFile(join(folder, 'var', 'liveness', `${writer}.json`), '{}')
}

let scratch = '', folder = '', state = '', home = ''
let session: DaemonSession
let sent = 0
const env = () => ({ HOME: home, XDG_STATE_HOME: state, POSITRONIC_INSTANCE: 'nova' })

/** Write `edit` to a file, send it with `positronic answer --file`, and let the run read it. */
const answer = async (edit: object): Promise<void> => {
  const file = join(scratch, 'edit.json')
  await writeFile(file, JSON.stringify({ runId: 'wait-run', origin: { kind: 'human', via: 'cli' }, ...edit }))
  sent += 1
  const result = await control(['answer', '--file', file], env(), () => sent)
  expect(result.code, result.stderr).toBe(0)
  await session.readInputs()
}
const add = (id: string, ...preconditions: object[]) => answer({
  kind: 'add',
  task: { id, budget: 1, minutes: 5, lock: null, cwd: folder, brief: 'A row.', ...(preconditions.length === 0 ? {} : { preconditions }) },
})
const amend = (id: string, patch: object) => answer({ kind: 'amend', task: id, patch })

const refused = async (): Promise<string[][]> => (await session.log.events()).flatMap((event) =>
  event.kind === 'queue.edited' && event.outcome.kind === 'rejected'
    ? [[event.edit.kind, event.outcome.why, event.outcome.detail]]
    : [])
const queued = () => session.state.queue.map((row) => String(row.id))

const openRun = async (): Promise<void> => {
  scratch = await mkdtemp(join(tmpdir(), 'positronic-queue-wait-'))
  home = join(scratch, 'home')
  folder = join(scratch, 'instance')
  state = join(scratch, 'state')
  await Promise.all([mkdir(home), mkdir(folder)])
  const answers = ['nova', folder, 'codex', '', '']
  const config = await questions(async () => answers.shift()!, home)
  config.lanes.push({ name: 'night', at: '23:00', until: '08:00', on: true })
  await writeConfig(config)
  sent = 0
  session = await boot(['--config', folder, '--lane', 'night', '--run', 'wait-run'], env(), {
    instanceClaim: 'shared' as const,
    locks: machineLocks({ instance: config.name, root: join(state, 'positronic', 'machine', 'locks') }),
  })
}

describe('a queue-edit control file sent to a live run', () => {
  beforeEach(openRun)
  afterEach(async () => {
    await session.close()
    await rm(scratch, { recursive: true, force: true })
  })

  it('refuses an add that closes a cycle of after rows, naming the row', async () => {
    await add('a-row', after('b-row'))
    await add('b-row', after('a-row'))

    expect(await refused()).toEqual([['add', 'wait-never-clears', `b-row: ${cycle('b-row', 'a-row', 'b-row')}`]])
    expect(queued()).toEqual(['a-row'])
  })

  it('refuses an amend that closes a cycle, and leaves the row as it was', async () => {
    await add('a-row')
    await add('b-row', after('a-row'))
    await amend('a-row', { preconditions: [after('b-row')] })

    expect(await refused()).toEqual([['amend', 'wait-never-clears', `a-row: ${cycle('a-row', 'b-row', 'a-row')}`]])
    expect(session.state.queue[0]).not.toHaveProperty('preconditions')
  })

  it('refuses a cycle that runs through a liveness marker', async () => {
    await add('b-row')
    await add('a-row', marker('b-row'))
    await amend('b-row', { preconditions: [after('a-row')] })

    expect(await refused()).toEqual([['amend', 'wait-never-clears', `b-row: ${cycle('b-row', 'a-row', 'b-row')}`]])
  })

  it('refuses an add or amend that gates on a marker no row writes', async () => {
    await add('c-row', marker('nobody'))
    await add('d-row')
    await amend('d-row', { preconditions: [marker('nobody')] })

    expect(await refused()).toEqual([
      ['add', 'wait-never-clears', `c-row: ${dead('nobody')}`],
      ['amend', 'wait-never-clears', `d-row: ${dead('nobody')}`],
    ])
    expect(queued()).toEqual(['d-row'])
  })

  it('takes a marker that a queued row writes, or that is already on disk', async () => {
    await writeMarker(folder, 'gpu-worker')
    await add('writer')
    await add('reader', marker('writer'))
    await add('gpu-row', marker('gpu-worker'))

    expect(await refused()).toEqual([])
    expect(queued()).toEqual(['writer', 'reader', 'gpu-row'])
  })

  it('refuses a marker whose writer finished without writing it', async () => {
    await add('writer')
    await session.log.append({ kind: 'sentinel.seen', task: taskId('writer'), at: instant(1), seenAt: instant(1), outcome: 'done', next: '' })
    await add('reader', marker('writer'))

    expect(await refused()).toEqual([['add', 'wait-never-clears', `reader: ${dead('writer')}`]])
  })

  it('takes an edit that leaves an already stuck wait as it found it', async () => {
    await add('writer')
    await add('reader', marker('writer'))
    await answer({ kind: 'drop', task: 'writer', why: 'not needed' })
    await amend('reader', { budget: 2 })

    expect(await refused()).toEqual([])
    expect(Number(session.state.queue[0]?.budget)).toBe(2)
  })
})

describe('the weekly planner ingest', () => {
  let s: Awaited<ReturnType<typeof simulation>>
  beforeEach(async () => { s = await simulation() })
  afterEach(async () => { await s.close() })

  const gated = (id: string, ...preconditions: NonNullable<ScheduledRow['preconditions']>): ScheduledRow =>
    ({ ...row(s.root, id), preconditions })
  const accepted = () => s.controller.state.rows.map((row) => row.id)
  const refusals = () => s.controller.state.refusals.filter((refusal) => refusal.active)
    .map((refusal) => [refusal.row, refusal.reason])

  it('refuses rows in a cycle or behind a dead marker, and keeps the rest', async () => {
    await s.rows([
      gated('a-row', after('b-row')), gated('b-row', after('a-row')),
      gated('c-row', marker('nobody')), row(s.root, 'd-row'),
    ])
    await s.controller.tick()

    expect(accepted()).toEqual(['d-row'])
    expect(refusals()).toEqual([
      ['a-row', cycle('a-row', 'b-row', 'a-row')],
      ['b-row', cycle('b-row', 'a-row', 'b-row')],
      ['c-row', dead('nobody')],
    ])
    expect(s.messages).toContain(`Planner rejected c-row: ${dead('nobody')}. Valid and previously accepted rows continue.`)
  })

  it('refuses a row gated on the marker of a row it refused', async () => {
    await s.rows([gated('a-row', marker('nobody')), gated('b-row', marker('a-row'))])
    await s.controller.tick()

    expect(accepted()).toEqual([])
    expect(refusals()).toEqual([['a-row', dead('nobody')], ['b-row', dead('a-row')]])
  })

  it('refuses the row that closes a cycle with one already accepted', async () => {
    await s.rows([gated('a-row', after('b-row'))])
    await s.controller.tick()
    await s.rows([gated('a-row', after('b-row')), gated('b-row', after('a-row'))])
    await s.controller.tick()

    expect(accepted()).toEqual(['a-row'])
    expect(refusals()).toEqual([['b-row', cycle('b-row', 'a-row', 'b-row')]])
  })

  it('takes a marker that is on disk, or that a running row will write', async () => {
    await writeMarker(s.config.folder, 'gpu-worker')
    await s.rows([row(s.root, 'writer'), gated('gpu-row', marker('gpu-worker'))])
    await s.controller.tick()
    expect(s.launched).toContain('writer')
    await s.rows([gated('reader', marker('writer'))])
    await s.controller.tick()

    expect(accepted()).toEqual(['writer', 'gpu-row', 'reader'])
    expect(refusals()).toEqual([])
  })

  it('does not refuse an accepted row again once its writer has finished without the marker', async () => {
    await s.rows([row(s.root, 'writer'), gated('reader', marker('writer'))])
    await s.controller.tick()
    await s.finish('writer')
    await s.controller.tick()
    await s.controller.tick()

    expect(refusals()).toEqual([])
  })
})

describe('positronic queue check', () => {
  it('names a cycle that runs through a marker, by the same rule', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'positronic-queue-check-wait-'))
    try {
      const file = join(folder, 'queue.json')
      const task = (id: string, precondition: object) => ({ id, budget: 1, minutes: 5, lock: null, cwd: folder, brief: 'A row.', preconditions: [precondition] })
      await writeFile(file, JSON.stringify({ rows: [task('a-row', marker('b-row')), task('b-row', after('a-row'))] }))

      expect((await queueCheck([file])).stdout).toBe(
        `queue.rowRefused a-row: ${cycle('a-row', 'b-row', 'a-row')}\nqueue.rowRefused b-row: ${cycle('b-row', 'a-row', 'b-row')}\n`)
    } finally {
      await rm(folder, { recursive: true, force: true })
    }
  })
})
