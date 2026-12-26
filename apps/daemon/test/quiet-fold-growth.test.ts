/**
 * `quiet-log-growth.test.ts` counts the events a quiet tick looks at in the log itself. This file counts
 * what it looks at in the lists, maps and sets folded from the log, which grow with it as well.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'

import { questions, writeConfig } from '../../cli/src/install-config.js'
import { boot } from '../src/main.js'
import { SIGNALS_A_ROUND, lengthenByRounds } from './support/folded-rounds.js'
import type { Line } from './support/log-reads.js'
import { countFoldedVisits, lengthenLog } from './support/log-reads.js'

/** The run stops to ask about a fault that it has raised, and cleared, in every round. */
const ESCALATES: readonly Line[] = [
  { kind: 'fault.raised', fault: { kind: 'control-malformed', path: '/scratch/control/bad.json', detail: 'not JSON' } },
  { kind: 'phase.entered', phase: 'escalating', from: 'dispatching', origin: { kind: 'schedule' }, causedBy: null },
]

const preconditions = (folder: string): Readonly<Record<string, readonly unknown[]>> => ({
  working: [],
  'waits-for-files': [{ kind: 'file-exists', glob: join(folder, 'gate') }, { kind: 'file-exists', glob: join(folder, 'marker') }],
  'waits-for-a-signal': [{ kind: 'signal', source: 'meter', match: { kind: 'event-kind', is: 'free' } }],
  'waits-for-news': [{ kind: 'signal', source: 'yearly', match: { kind: 'any' }, withinMs: 60_000 }],
})

async function scratchInstance() {
  const root = await mkdtemp(join(tmpdir(), 'positronic-quiet-folds-'))
  const home = join(root, 'home'), folder = join(root, 'instance'), state = join(root, 'state')
  const control = join(state, 'positronic', 'nova', 'control')
  await Promise.all([home, folder, control].map((path) => mkdir(path, { recursive: true })))
  const answers = ['nova', folder, 'claude', '', '']
  const config = await questions(async () => answers.shift()!, home)
  config.lanes.push({ name: 'night', at: '23:00', until: '08:00', on: true, concurrency: 1 })
  config.pools = { claude: { concurrency: 1 } }
  await writeConfig({
    ...config,
    // The clock never fires in this run, so a search for its last signal finds none in the whole log.
    sources: [{ kind: 'path', id: 'watch', glob: 'watched/*' }, { kind: 'clock', id: 'yearly', cron: '0 0 1 7 *' }],
  })
  for (const [index, [id, needs]] of Object.entries(preconditions(folder)).entries()) {
    await writeFile(join(control, `00${index}-add.json`), JSON.stringify({
      kind: 'add', runId: 'folding', origin: { kind: 'human', via: 'cli' },
      task: { id, budget: 1, minutes: 300, lock: null, cwd: folder, brief: `Do ${id}.`, agent: { kind: 'claude' }, preconditions: needs },
    }))
  }
  return { root, home, folder, state }
}

/** What a quiet minute visits in the daemon's folds once its log is longer by `rounds` rounds. */
async function quietMinute(rounds: number, { restart = false, escalating = false }) {
  const { root, home, folder, state } = await scratchInstance()
  let now = new Date(2026, 0, 14, 23, 30).getTime()
  const start = async () => {
    const booted = await boot(['--config', folder, '--lane', 'night', '--run', 'folding'], { HOME: home, XDG_STATE_HOME: state }, {
      now: () => now,
      herdrRun: () => JSON.stringify({ result: {} }),
      taskAdapters: { claude: {
        start: async ({ name }) => ({ runner: `p:${name!}` }),
        readiness: () => ({ kind: 'ready' }),
        usage: () => null,
      } },
      readPoolBudget: async () => ({ kind: 'not-required' as const }),
      measureDisk: async () => 1n << 50n,
      probeHarness: async () => undefined,
      observePane: async () => ({ kind: 'open', screen: 'Reading file.', state: 'working' }),
      hasTaskPane: async () => true,
      sendPrompt: async () => {},
      reportBack: { resolver: { resolve: () => null }, deliver: async () => {} },
      pullRequests: async () => [],
    })
    if ('reason' in booted) throw new Error(`the run was already ${booted.reason}`)
    return booted
  }
  let session = await start()
  const tick = async (times = 1) => {
    for (let i = 0; i < times; i++) {
      now += 1_000
      await session.readInputs()
      await session.observeTasks()
      const decision = await session.nextDecision()
      await session.reportBlocked()
      await session.dispatch(decision)
    }
  }
  try {
    await tick(5)
    expect(session.state.running.map((row) => String(row.task.id))).toEqual(['working'])
    expect(session.state.queue).toHaveLength(4)

    await lengthenByRounds(session.log, rounds, now, folder)
    if (escalating) await lengthenLog(session.log, ESCALATES.length, now, (index) => ESCALATES[index]!)
    if (restart) {
      await session.close()
      session = await start()
    }
    // The row's screen never changes, so it is stuck within 40 looks and the run files a retry of it, once.
    await tick(45)

    const before = (await session.log.events()).length
    const folded = countFoldedVisits()
    try {
      // The counted lists are new to the daemon, so it reads each once more.
      await tick()
      folded.visits()
      await tick(60)
    } finally {
      folded.stop()
    }
    const wrote = (await session.log.events()).slice(before).map((event) => event.kind)
    return { visits: folded.visits(), phase: session.state.phase, signals: session.state.world.signals.length, wrote }
  } finally {
    await session.close()
    await rm(root, { recursive: true, force: true })
  }
}

it.each([
  ['while a row works', {}, 'dispatching'],
  ['after a restart', { restart: true }, 'dispatching'],
  ['while the run escalates', { escalating: true }, 'escalating'],
])('visits no more of what a long log folds to than of a short one %s', async (_name, options, phase) => {
  const short = await quietMinute(5, options)
  const long = await quietMinute(105, options)

  expect(long.phase).toBe(phase)
  expect(long.signals).toBe(short.signals + 100 * SIGNALS_A_ROUND)
  expect(long.wrote).toEqual(short.wrote)
  expect(long.visits).toEqual(short.visits)
}, 60_000)
