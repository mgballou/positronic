import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'

import { questions, writeConfig } from '../../cli/src/install-config.js'
import { boot } from '../src/main.js'
import { countEventsLookedAt, lengthenLog } from './support/log-reads.js'

afterEach(() => { vi.restoreAllMocks() })

const ROWS = ['waiting-one', 'waiting-two', 'working-one', 'working-two']

/** Herdr as it answers for open panes, whose screens change at each look when `painting`. `calls` keeps the subcommands asked. */
function quietHerdr(painting: boolean) {
  const names: string[] = [], calls: string[] = []
  let screens = 0
  const run = (_command: string, args: string[]): string => {
    const [area, verb, name] = args[0] === '--session' ? args.slice(2) : args
    calls.push(`${area} ${verb}`)
    const listed = () => names.map((label) => ({ label, name: label, pane_id: `p:${label}`, workspace_id: `ws:${label}` }))
    if (area === 'workspace' && verb === 'create') {
      const label = args[args.indexOf('--label') + 1]!
      names.push(label)
      return JSON.stringify({ result: { workspace: { workspace_id: `ws:${label}` }, root_pane: { pane_id: `p:${label}` } } })
    }
    if (verb === 'list') return JSON.stringify({ result: { [`${area}s`]: listed() } })
    if (area === 'pane' && verb === 'read') return JSON.stringify({ result: { text: `Reading file ${painting ? screens += 1 : screens}.` } })
    if (area === 'agent' && verb === 'get') {
      return JSON.stringify({ result: { agent: { name, pane_id: `p:${name}`, agent_status: 'working' } } })
    }
    return JSON.stringify({ result: {} })
  }
  return { calls, run }
}

async function scratchInstance() {
  const root = await mkdtemp(join(tmpdir(), 'positronic-quiet-growth-'))
  const home = join(root, 'home'), folder = join(root, 'instance'), state = join(root, 'state')
  const control = join(state, 'positronic', 'nova', 'control')
  await Promise.all([home, folder, control].map((path) => mkdir(path, { recursive: true })))
  const answers = ['nova', folder, 'claude', '', '']
  const config = await questions(async () => answers.shift()!, home)
  config.lanes.push({ name: 'night', at: '23:00', until: '08:00', on: true, concurrency: 2 })
  config.pools = { claude: { concurrency: 2 } }
  await writeConfig(config)
  return { root, home, folder, state, control }
}

/**
 * What a quiet minute reads from a run whose log holds `filler` more events: how many events the loop
 * looks at in the log it already holds, and the herdr calls it makes.
 */
async function quietMinute(filler: number, { restart = false, painting = true } = {}) {
  const { root, home, folder, state, control } = await scratchInstance()
  let now = new Date(2026, 0, 14, 23, 30).getTime()
  const herdr = quietHerdr(painting)
  const start = async () => {
    const booted = await boot(['--config', folder, '--lane', 'night', '--run', 'growing'], { HOME: home, XDG_STATE_HOME: state }, {
      now: () => now,
      herdrRun: herdr.run,
      taskAdapters: { claude: {
        async start({ name }) {
          herdr.run('herdr', ['workspace', 'create', '--label', name!])
          return { runner: `p:${name!}` }
        },
        readiness: () => ({ kind: 'ready' }),
        usage: () => null,
      } },
      readPoolBudget: async () => ({ kind: 'not-required' as const }),
      measureDisk: async () => 1n << 50n,
      probeHarness: async () => undefined,
      sendPrompt: async () => {},
      reportBack: { resolver: { resolve: () => null }, deliver: async () => {} },
      pullRequests: async () => [],
    })
    if ('reason' in booted) throw new Error(`the run was already ${booted.reason}`)
    return booted
  }
  let session = await start()
  const tick = async () => {
    now += 1_000
    await session.readInputs()
    await session.observeTasks()
    const decision = await session.nextDecision()
    await session.reportBlocked()
    await session.dispatch(decision)
  }
  try {
    for (const [index, id] of ROWS.entries()) {
      await writeFile(join(control, `00${index}-add.json`), JSON.stringify({
        kind: 'add', runId: 'growing', origin: { kind: 'human', via: 'cli' },
        task: {
          id, budget: 1, minutes: 300, lock: null, cwd: folder, brief: `Do ${id}.`, agent: { kind: 'claude' },
          ...(id.startsWith('waiting') ? { preconditions: [{ kind: 'file-exists', glob: join(folder, 'marker') }] } : {}),
        },
      }))
    }
    // A row whose screen never changes is stuck within 40 looks.
    for (let i = 0; i < (painting ? 5 : 40); i++) await tick()
    expect((await session.log.events()).filter((event) => event.kind === 'task.stuck')).toHaveLength(painting ? 0 : 2)
    expect(session.state.running.map((row) => String(row.task.id)).sort()).toEqual(['working-one', 'working-two'])

    await lengthenLog(session.log, filler, now)
    if (restart) {
      await session.close()
      session = await start()
    }
    for (let i = 0; i < 5; i++) await tick()

    const looked = countEventsLookedAt()
    herdr.calls.length = 0
    const before = (await session.log.events()).length
    for (let i = 0; i < 60; i++) await tick()
    const events = await session.log.events()
    return { looked: looked(), calls: [...herdr.calls], held: before, wrote: events.length - before }
  } finally {
    vi.restoreAllMocks()
    await session.close()
    await rm(root, { recursive: true, force: true })
  }
}

it.each([
  ['while its rows work', {}],
  ['after a restart', { restart: true }],
  ['after a restart that finds its rows stuck', { restart: true, painting: false }],
])('looks at no more of a long log than of a short one %s', async (_name, options) => {
  const short = await quietMinute(0, options)
  const long = await quietMinute(3_000, options)

  expect(long.held).toBe(short.held + 3_000)
  expect(long.wrote).toBe(short.wrote)
  expect(long.looked).toBe(short.looked)
  // Each fold looks at the ends of what it has read and at what is new, and nowhere else.
  expect(long.looked / 60).toBeLessThan(200)
}, 60_000)

it('asks herdr once for the seats of every running row, not once for each', async () => {
  const { calls } = await quietMinute(0)
  const count = (call: string) => calls.filter((made) => made === call).length / 60

  // One look at each of the two panes, and one list for the seats they hold.
  expect(count('pane read')).toBe(2)
  expect(count('pane list')).toBe(3)
}, 60_000)
