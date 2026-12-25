/**
 * One rule set for every run with a cutoff, whichever route drives it. The cases are
 * the product of route, time left at the first start, what fails near the cutoff, and
 * whether the daemon restarts between polls:
 *
 * - a row starts only if its planned minutes end by its run's cutoff
 * - a row still running at the cutoff is asked once to wrap up, then abandoned once
 * - a run that abandoned work ends once, after a recap that names it
 */
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { expect, it } from 'vitest'

import { instant, taskId } from '../../../packages/deciding/src/index.js'
import { boot } from '../src/main.js'
import type { DaemonSession } from '../src/main.js'
import { row, simulation } from './fixtures/weekly.js'

const MINUTE = 60_000
const ROUTES = ['lane', 'weekly'] as const
/** Time left before the cutoff, less the row's estimate. */
const SPARE = [-MINUTE, -1, 0, MINUTE]
const FAULTS = ['none', 'first request lost', 'recap unwritable', 'killed after abandoning', 'killed while publishing'] as const
const CASES = ROUTES.flatMap(route => SPARE.flatMap(spare => FAULTS.flatMap(fault => [false, true].map(restarts => ({ route, spare, fault, restarts })))))

type Case = (typeof CASES)[number]
type Route = {
  readonly end: number
  readonly tick: () => Promise<void>
  readonly restart: () => Promise<void>
  /** The first run's session while it is open. */
  readonly session: () => DaemonSession | undefined
}

async function openRoute(c: Case, sim: Awaited<ReturnType<typeof simulation>>, clock: { now: number }): Promise<Route> {
  sim.options.dependencies.now = () => clock.now
  if (c.route === 'weekly') {
    const end = Date.parse('2026-11-08T13:00:00Z')
    clock.now = end - 60 * MINUTE
    await sim.restart()
    await sim.rows([row(sim.root, 'work')])
    return { end, tick: () => sim.controller.tick(), restart: () => sim.restart(), session: () => sim.controller.sessions.get('2026-11-08-unity') }
  }
  await sim.controller.close() // it holds the instance, and one run at a time may
  const { env, dependencies } = sim.options
  const end = new Date('2026-11-08T17:00:00').getTime() // a lane's window is in the machine's zone
  clock.now = end - 60 * MINUTE
  const open = () => boot(['--config', sim.config.folder, '--lane', 'daily', '--run', 'timed'], env, { ...dependencies.daemon, now: () => clock.now })
  const control = join(env.XDG_STATE_HOME, 'positronic', 'nova', 'control')
  const { id, budget, minutes, lock, cwd, brief, agent } = row(sim.root, 'work')
  await Promise.all([control, cwd!].map(path => mkdir(path, { recursive: true })))
  await writeFile(join(control, 'add.json'), JSON.stringify({
    kind: 'add', runId: 'timed', origin: { kind: 'human', via: 'cli' }, task: { id, budget, minutes, lock, cwd, brief, agent },
  }))
  let session: DaemonSession | undefined = await open()
  const close = async () => { await session?.close(); session = undefined }
  return {
    end,
    session: () => session,
    restart: async () => { if (session !== undefined) { await close(); session = await open() } },
    tick: async () => {
      // The run loop polls every second, so a run passes through its opening phases at one time of day.
      for (let poll = 0; poll < 3 && session !== undefined; poll++) {
        await session.readInputs()
        await session.observeTasks()
        await session.dispatch(await session.nextDecision())
        if ((await session.log.events()).some(event => event.kind === 'run.ended')) await close()
      }
    },
  }
}

it.concurrent.each(CASES)('$route, spare $spare ms, $fault, restarts $restarts', async (c) => {
  const sim = await simulation()
  let route: Route | undefined
  try {
    const clock = { now: 0 }, asked: string[] = []
    let lose = c.fault === 'first request lost'
    Object.assign(sim.options.dependencies.daemon, { sendPrompt: async (name: string, body: string) => {
      if (!/wrap up/i.test(body)) return
      if (lose) { lose = false; throw new Error('pane did not take the message') }
      asked.push(name)
    } })
    route = await openRoute(c, sim, clock)
    const instance = join(sim.options.env.XDG_STATE_HOME, 'positronic', 'nova'), recaps = join(instance, 'recaps')
    const at = async (now: number) => {
      clock.now = now
      if (c.restarts) await route!.restart()
      await route!.tick()
    }
    const { end } = route, cutoff = end + 30 * MINUTE
    const estimate = row(sim.root, 'work').minutes * MINUTE

    const startAt = end - estimate - c.spare
    await at(startAt)
    const run = String(route.session()!.run)
    const started = sim.launched.includes('work')
    expect(started).toBe(c.spare >= 0)
    if (!started) { // the gate itself, for any route that proposes its own start
      const proposed = await route.session()!.admit({ phase: 'dispatching', events: [], commands: [{ kind: 'start-task', task: taskId('work'), pool: 'claude' }] })
      expect(proposed.commands).toEqual([])
    }

    await at(end)
    if (c.route === 'weekly' && !started) expect(sim.launched).toEqual(['work']) // its next window has room
    await at(end + MINUTE)
    await at(cutoff - 1)
    if (started) {
      expect(asked).toEqual(['work'])
      const session = route.session()!
      expect(session.state.running).toHaveLength(1)
      if (c.fault === 'recap unwritable') await writeFile(recaps, 'not a folder')
      if (c.fault.startsWith('killed')) {
        clock.now = cutoff
        const said = { at: instant(cutoff), origin: { kind: 'schedule' }, causedBy: null } as const
        const abandoned = await session.log.append({ ...said, kind: 'task.abandoned', task: taskId('work'), why: 'deadline', lastSignal: { kind: 'went-working', at: instant(startAt) } })
        if (c.fault === 'killed while publishing') await session.log.append({ ...said, kind: 'recap.publishing', recap: session.state.title, causedBy: abandoned.id })
        await route.restart()
      }
    }
    await at(cutoff)
    await rm(recaps, { force: true }).catch(() => undefined) // a folder stays: only the blocking file goes
    for (const later of [1, 2, 3]) await at(cutoff + later * MINUTE)

    const events = (await readFile(join(instance, 'runs', run, 'log.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line) as { kind: string; at: number; why?: string })
    const count = (kind: string) => events.filter(event => event.kind === kind).length
    expect(count('task.started')).toBe(started ? 1 : 0)
    if (!started) { expect(count('task.wrap_up_asked') + count('task.abandoned')).toBe(0); return }
    expect(asked).toEqual(['work'])
    expect(events.filter(event => event.kind === 'task.abandoned').map(event => event.why)).toEqual(['deadline'])
    expect([count('recap.published'), count('run.ended')]).toEqual([1, 1])
    expect(events.findIndex(event => event.kind === 'run.ended')).toBeGreaterThan(events.findIndex(event => event.kind === 'recap.published'))
    // A failed or killed publish waits out its retry delay; every other run ends in the cutoff poll.
    if (!['recap unwritable', 'killed while publishing'].includes(c.fault)) expect(events.find(event => event.kind === 'run.ended')!.at).toBe(cutoff)
    expect(await readFile(join(recaps, `${run}.json`), 'utf8')).toContain('work')
  } finally {
    await route?.session()?.close()
    await sim.close()
  }
}, 30_000)
