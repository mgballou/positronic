import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { Event, EventDraft, RunSeed, RunState } from '../../../packages/deciding/src/index.js'
import { EMPTY_RUN_STATE, costPerPoint, decide, eventId, instant, mins, percent, reduce, zone } from '../../../packages/deciding/src/index.js'
import type { EventLog } from '../../../packages/store/src/event-log.js'
import { fileProposal } from '../../../packages/runtime/src/index.js'
import { questions, writeConfig } from '../../cli/src/install-config.js'
import { boot } from '../src/main.js'
import { loadQueueFiles } from '../src/queue-loader.js'

/**
 * A filed proposal is a runnable lane row: the daemon's own queue loader
 * (`loadQueueFiles`, over `readQueueFolder` and `mapAdoptedRow`) reads the file
 * `fileProposal` writes and adds the row, and a booted daemon would start it.
 */

const seed: RunSeed = {
  zone: zone('America/New_York'), rate: costPerPoint(0.39), ceiling: percent(85), deadline: null,
  concurrency: 1, idleSpan: mins(20), refill: false, recapWait: mins(10),
}

const BRIEF = `# Fix the stuck lane

## Goal
Make the lane settle when its last row finishes.

## Check
\`\`\`sh
pnpm exec vitest run apps/daemon/test/file-proposal.test.ts
\`\`\`
`

const scratches: string[] = []
afterEach(async () => {
  for (const scratch of scratches.splice(0)) await rm(scratch, { recursive: true, force: true })
})

async function scratchFolder(): Promise<string> {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-file-proposal-'))
  scratches.push(scratch)
  return scratch
}

function memoryLog(): EventLog & { readonly list: Event[] } {
  const list: Event[] = []
  return {
    list,
    events: async () => [...list],
    append: async (draft: EventDraft) => {
      const event = { ...draft, id: eventId(`proposal-${list.length + 1}`) } as Event
      list.push(event)
      return event
    },
    replay: async (state: RunState) => list.reduce(reduce, state),
  }
}

describe('a filed proposal loads through the daemon queue loader', () => {
  it('adds the filed row with its admission values and refuses nothing', async () => {
    const scratch = await scratchFolder()
    const folder = join(scratch, 'instance')
    const cwd = join(scratch, 'work', 'positronic')
    await mkdir(folder, { recursive: true })
    await mkdir(cwd, { recursive: true })

    const filed = await fileProposal({
      folder,
      lane: 'main',
      name: 'Fix the stuck lane',
      brief: BRIEF,
      cwd,
      budget: 4.5,
      minutes: 45,
      planMinutes: 20,
      lock: 'positronic',
      project: 'positronic',
      class: 'code',
      workKind: 'code',
      authorModel: 'claude-sonnet-5-5',
      agent: { kind: 'claude', model: 'claude-opus-5-5', effort: 'high' },
      pools: ['claude'],
      fragments: ['pull-request'],
      preconditions: [{ kind: 'after', tasks: ['earlier-row'] }],
    })
    expect(filed.filed).toBe(true)

    const log = memoryLog()
    const loaded = await loadQueueFiles(log, EMPTY_RUN_STATE(seed), {
      folder, lane: 'main', home: join(scratch, 'home'), now: instant(Date.now()),
    })

    const kinds = log.list.map((event) => event.kind)
    expect(kinds).not.toContain('queue.fileRefused')
    expect(kinds).not.toContain('queue.rowRefused')
    expect(loaded).toMatchObject({ added: 1, refused: 0 })
    expect(loaded.state.unreadFiles ?? []).toEqual([])

    const adds = log.list.flatMap((event) => event.kind === 'queue.edited' && event.edit.kind === 'add' ? [event.edit.task] : [])
    expect(adds).toHaveLength(1)
    expect(adds[0]).toMatchObject({
      id: 'fix-the-stuck-lane',
      budget: 4.5,
      minutes: mins(45),
      planMinutes: mins(20),
      lock: 'positronic',
      project: 'positronic',
      brief: 'queue/briefs/fix-the-stuck-lane.md',
      cwd,
      class: 'code',
      workKind: 'code',
      authorModel: 'claude-sonnet-5-5',
      agent: { kind: 'claude', model: 'claude-opus-5-5', effort: 'high' },
      pools: ['claude'],
      fragments: ['pull-request'],
      preconditions: [{ kind: 'after', tasks: ['earlier-row'] }],
    })
    expect(loaded.state.queue.map((task) => String(task.id))).toEqual(['fix-the-stuck-lane'])
  })
})

describe('a filed proposal in a running lane', () => {
  it('is started by a booted daemon on its next input tick', async () => {
    const scratch = await scratchFolder()
    const home = join(scratch, 'home')
    const state = join(scratch, 'state')
    const folder = join(scratch, 'instance')
    const cwd = join(scratch, 'work', 'repo')
    const run = 'proposal-run'
    const instanceState = join(state, 'positronic', 'proposal-boot')
    await Promise.all([
      mkdir(home, { recursive: true }), mkdir(folder, { recursive: true }), mkdir(cwd, { recursive: true }),
      mkdir(join(instanceState, 'control'), { recursive: true }),
    ])
    const answers = ['proposal-boot', folder, 'claude', '', '']
    const config = await questions(async () => answers.shift()!, home)
    config.lanes.push({ name: 'night', at: '23:00', until: '08:00', on: true })
    await writeConfig(config)
    // The scratch run is stopped by its own control file; `decide` below asks what a dispatching run would start.
    await writeFile(join(instanceState, 'control', `${run}-000-stop.json`), JSON.stringify({
      kind: 'control', verb: 'stop', runId: run, origin: { kind: 'human', via: 'cli' },
    }))

    const session = await boot(['--config', folder, '--lane', 'night', '--run', run], {
      ...process.env, HOME: home, XDG_STATE_HOME: state,
    })
    try {
      await session.readInputs()
      const filed = await fileProposal({ folder, lane: 'night', name: 'Retry the stuck row', brief: BRIEF, cwd })
      expect(filed.filed).toBe(true)

      const after = (await session.readInputs()).state
      const events = await session.log.events()
      expect(events.filter((event) => event.kind === 'queue.fileRefused' || event.kind === 'queue.rowRefused')).toEqual([])
      expect(after.unreadFiles ?? []).toEqual([])
      expect(after.queue.map((task) => String(task.id))).toContain('retry-the-stuck-row')

      const start = decide({ ...after, phase: 'dispatching', stopped: null }, instant(Date.now())).commands
        .find((command) => command.kind === 'start-task' && String(command.task) === 'retry-the-stuck-row')
      expect(start).toBeDefined()
    } finally {
      await session.close()
    }
  }, 30_000)
})
