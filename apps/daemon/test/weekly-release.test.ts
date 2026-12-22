import { expect, it } from 'vitest'
import { ReleaseRestart } from '../src/release-restart.js'
import type { ReleaseCheck } from '../src/release-restart.js'
import type { WeeklyDependencies } from '../src/weekly.js'
import { row, simulation } from './fixtures/weekly.js'
import { activeRuns } from '../../cli/src/active-run.js'
import { defaultLocksRoot, machineLocks } from '../../../packages/locks/src/index.js'
import { join } from 'node:path'

async function checked(answers: Omit<ReleaseCheck, 'release'>[]) {
  const sim = await simulation()
  const seen = { checks: 0, releasedWith: [] as number[] }
  const dependencies: WeeklyDependencies = sim.options.dependencies
  dependencies.beforeRun = async () => {
    seen.checks++
    return { ...answers.shift(), release: async () => { seen.releasedWith.push(sim.controller.sessions.size) } }
  }
  return { sim, seen }
}

const notes = async (sim: Awaited<ReturnType<typeof simulation>>) => Promise.all([...sim.controller.sessions.values()].map(async session =>
  (await session.log.events()).flatMap(event => event.kind === 'run.started' ? [event.releaseNote] : [])))

it('checks for a release once per new titled run, logs the note, and never for a run it resumes', async () => {
  const { sim, seen } = await checked([{ note: 'rc.4 failed; using rc.3' }])
  try {
    sim.at('09:00:01')
    await sim.controller.tick()
    await sim.controller.tick()
    expect(seen).toEqual({ checks: 1, releasedWith: [1] })
    expect(await notes(sim)).toEqual([['rc.4 failed; using rc.3']])
    // The scheduler restarts with the run still open, as after a crash: the run keeps its engine.
    await sim.restart()
    await sim.controller.tick()
    expect(seen.checks).toBe(1)
    expect(sim.controller.sessions.size).toBe(1)
  } finally { await sim.close() }
})

it('saves nothing of a run it hands over, so the next scheduler opens it as new', async () => {
  const { sim, seen } = await checked([{ runtime: '/releases/rc.4', note: 'updated to rc.4' }, { note: 'updated to rc.4' }])
  try {
    sim.at('09:00:01')
    await expect(sim.controller.tick()).rejects.toThrow(ReleaseRestart)
    expect(sim.controller.state.runs).toEqual([])
    expect(seen.releasedWith).toEqual([0])
    await sim.restart()
    await sim.controller.tick()
    expect(await notes(sim)).toEqual([['updated to rc.4']])
  } finally { await sim.close() }
})

it('sees an idle instance between windows that touch, and a live run while the first still has work', async () => {
  for (const busy of [false, true]) {
    const sim = await simulation()
    const { env } = sim.options, live: string[][] = []
    const locks = machineLocks({ instance: 'nova', root: defaultLocksRoot(env, env.HOME) })
    const dependencies: WeeklyDependencies = sim.options.dependencies
    dependencies.beforeRun = async () => {
      live.push((await activeRuns('nova', join(env.XDG_STATE_HOME, 'positronic/nova'), locks)).map(run => run.run))
      return { release: async () => undefined }
    }
    try {
      if (busy) await sim.rows([row(sim.root, 'long-row')])
      sim.at('12:59:00')
      await sim.controller.tick()
      expect(sim.launched).toEqual(busy ? ['long-row'] : [])
      sim.at('13:00:00')
      await sim.controller.tick()
      expect(live).toEqual([[], busy ? ['weekly-daily-2026-11-08-unity'] : []])
    } finally { await sim.close() }
  }
})
