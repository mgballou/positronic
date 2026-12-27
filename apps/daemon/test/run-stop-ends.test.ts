import { appendFile, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'

import { absPath, dollars, instant, mins, paneId, ruleId, runId, taskId } from '../../../packages/deciding/src/index.js'
import { machineLocks } from '../../../packages/locks/src/index.js'
import { FileEventLog } from '../../../packages/store/src/file-event-log.js'
import { questions, writeConfig } from '../../cli/src/install-config.js'
import { writeScheduleStop } from '../../cli/src/control.js'
import { runClaimResource } from '../src/claim.js'
import { boot } from '../src/main.js'
import { runSession } from '../src/run-loop.js'

type Places = { readonly instance: string; readonly sibling: string; readonly archive: string; readonly lockRoot: string }

const siblingLogs = async ({ instance }: Places, kind: 'run.ended' | 'run.stopped'): Promise<void> => {
  const log = await FileEventLog.open(absPath(instance), runId('broken-sibling'))
  const common = { at: instant(1), origin: { kind: 'schedule' }, causedBy: null } as const
  await log.append(kind === 'run.ended' ? { kind, outcome: 'finished', ...common } : { kind, ...common })
  await log.close()
}

/** Leave the sibling's run claim where a dead holder's lock would be, as text no lock record matches. */
const breakClaim = async ({ lockRoot }: Places): Promise<void> => {
  const locks = machineLocks({ instance: 'nova', root: lockRoot })
  const taken = await locks.acquire({ kind: 'resource', resource: runClaimResource('nova', 'broken-sibling') })
  if (taken.kind !== 'held') throw new Error('the sibling claim was not free')
  await writeFile(taken.lock.path, 'not a lock record')
}

// Each fault is a file of the wrong shape, not a mode bit, so it also refuses root.
it.each<{ fault: string; break: (places: Places) => Promise<void>; ownArchiveWorks?: false }>([
  { fault: 'its log cannot be opened', break: async ({ sibling }) => { await mkdir(join(sibling, 'log.jsonl'), { recursive: true }) } },
  { fault: 'its run folder is a plain file', break: async ({ sibling }) => { await writeFile(sibling, '') } },
  {
    fault: 'it ended and the control archive is a plain file', ownArchiveWorks: false,
    break: async (places) => { await siblingLogs(places, 'run.ended'); await writeFile(places.archive, '') },
  },
  {
    fault: 'it stopped and the control archive is a plain file', ownArchiveWorks: false,
    break: async (places) => { await siblingLogs(places, 'run.stopped'); await writeFile(places.archive, '') },
  },
  {
    // `ENOENT` with the control still in place: a broken folder, not a file another reader took.
    fault: 'it ended and its archive folder is a dangling link',
    break: async (places) => {
      await siblingLogs(places, 'run.ended')
      await mkdir(places.archive)
      await symlink(join(places.instance, 'gone', 'archive'), join(places.archive, 'broken-sibling'))
    },
  },
  {
    fault: 'it stopped and its run claim cannot be read',
    break: async (places) => { await siblingLogs(places, 'run.stopped'); await breakClaim(places) },
  },
])('ends the process on stop with a foreign control for a sibling when $fault', async ({ break: breakPlaces, ownArchiveWorks = true }) => {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-stop-ends-'))
  const home = join(scratch, 'home')
  const folder = join(scratch, 'instance')
  const state = join(scratch, 'state')
  const lockRoot = join(state, 'positronic', 'machine', 'locks')
  const now = new Date(2026, 11, 13, 23, 30).getTime()
  await Promise.all([mkdir(home), mkdir(folder)])
  const answers = ['nova', folder, 'codex', '', '']
  const config = await questions(async () => answers.shift()!, home)
  config.lanes.push(
    { name: 'night', at: '23:00', until: '08:00', on: true },
    { name: 'day', at: '08:00', until: '23:00', on: true, concurrency: 1 },
  )
  await writeConfig(config)
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: state }
  const dependencies = {
    instanceClaim: 'shared' as const,
    locks: machineLocks({ instance: config.name, root: lockRoot }),
    now: () => now,
    probeHarness: async () => {},
    sendPrompt: async () => {},
    reportBack: { resolver: { resolve: () => null }, deliver: async () => {} },
    observePane: async () => ({ kind: 'open' as const, screen: '' }),
  }
  const session = await boot(['--config', folder, '--lane', 'night', '--run', 'stopped-run'], env, dependencies)
  try {
    const instance = join(state, 'positronic', 'nova')
    await mkdir(join(instance, 'control'), { recursive: true })
    await breakPlaces({ instance, sibling: join(instance, 'runs', 'broken-sibling'), archive: join(instance, 'control', 'archive'), lockRoot })
    const foreignControl = join(instance, 'control', '000-foreign.json')
    await writeFile(foreignControl, JSON.stringify({
      kind: 'control', verb: 'stop', runId: 'broken-sibling', origin: { kind: 'human', via: 'cli' },
    }))
    await writeScheduleStop(config.name, String(session.run), env, now)

    // Answer after the dispatch that sends the prompt, not from a timed loop. The clock is frozen, so
    // the report deadline never comes: a loop that gives up before the prompt leaves the run no way to end.
    let answered = false
    const answerRecap = async (): Promise<void> => {
      if (answered) return
      const events = await session.log.events()
      if (!events.some((event) => event.kind === 'prompt.sent' && event.prompt === 'build-recap')) return
      answered = true
      await writeFile(join(state, 'positronic', 'nova', 'control', '001-receipt.json'), JSON.stringify({
        kind: 'receipt', runId: String(session.run), recap: session.state.title, receipt: { kind: 'local-only' },
      }))
    }
    const result = await runSession({
      ...session,
      dispatch: async (decision) => {
        const outcome = await session.dispatch(decision)
        await answerRecap()
        return outcome
      },
      mergeCycle: async () => ({ skipped: 'not-due' as const }),
      haltMerging: () => {},
    }, { exitWhenEnded: true })

    const events = await session.log.events()
    expect(result).toBe('ended')
    const recapIndex = events.findIndex((event) => event.kind === 'recap.published')
    const endedIndex = events.findIndex((event) => event.kind === 'run.ended')
    expect(recapIndex).toBeGreaterThan(-1)
    expect(endedIndex).toBeGreaterThan(recapIndex)
    expect(events.filter((event) => event.kind === 'run.stopped')).toHaveLength(1)
    expect(await readdir(join(state, 'positronic', 'nova', 'control'))).toContain('000-foreign.json')
    expect(events.filter((event) => event.kind === 'control.foreign' && event.path === foreignControl)).toHaveLength(1)
    // The ended run files its own controls after `run.ended`; without an archive that costs the last phase line.
    if (!ownArchiveWorks) return
    const phases = events.filter((event) => event.kind === 'phase.entered').map((event) => event.phase)
    expect(phases).toContain('reporting')
    expect(phases.at(-1)).toBe('idle')
  } finally {
    await session.close()
    await rm(scratch, { recursive: true, force: true })
  }
})

it('admits with a sibling log containing an unknown future kind and reports the kind once', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-future-event-'))
  const home = join(scratch, 'home')
  const folder = join(scratch, 'instance')
  const state = join(scratch, 'state')
  const lockRoot = join(state, 'positronic', 'machine', 'locks')
  const now = new Date(2026, 11, 13, 23, 30).getTime()
  await Promise.all([mkdir(home), mkdir(folder)])
  const answers = ['nova', folder, 'codex', '', '']
  const config = await questions(async () => answers.shift()!, home)
  config.lanes.push(
    { name: 'night', at: '23:00', until: '08:00', on: true },
    { name: 'day', at: '08:00', until: '23:00', on: true, concurrency: 1 },
  )
  await writeConfig(config)
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: state }
  const dependencies = {
    instanceClaim: 'shared' as const,
    locks: machineLocks({ instance: config.name, root: lockRoot }),
    now: () => now,
    probeHarness: async () => {},
    sendPrompt: async () => {},
    reportBack: { resolver: { resolve: () => null }, deliver: async () => {} },
    observePane: async () => ({ kind: 'open' as const, screen: '' }),
  }
  const sibling = await boot(['--config', folder, '--lane', 'night', '--run', 'future-sibling'], env, dependencies)
  const current = await boot(['--config', folder, '--lane', 'day', '--run', 'current-run'], env, dependencies)
  try {
    const heldTask = { id: taskId('sibling-row'), budget: dollars(1), minutes: mins(5), lock: null, cwd: absPath(folder), brief: 'Hold shared capacity.' }
    await sibling.log.append({ kind: 'queue.loaded', tasks: [heldTask], at: instant(now), origin: { kind: 'schedule' }, causedBy: null })
    await sibling.log.append({
      kind: 'task.started', at: instant(now), task: heldTask.id, pane: paneId('sibling-pane'), model: null, effort: null,
      origin: { kind: 'core', rule: ruleId('daemon-test-start') }, causedBy: null,
    })
    await current.log.append({
      kind: 'queue.loaded', tasks: [{ id: taskId('current-row'), budget: dollars(1), minutes: mins(5), lock: null, cwd: absPath(folder), brief: 'Wait for capacity.' }],
      at: instant(now), origin: { kind: 'schedule' }, causedBy: null,
    })
    const unknown = JSON.stringify({ kind: 'task.newer_build_event', at: 1 })
    await appendFile(sibling.log.path, `${unknown}\n${unknown}\n`)

    const decision = await current.nextDecision()
    expect(decision.commands.some((command) => command.kind === 'start-task')).toBe(false)
    await appendFile(sibling.log.path, `${JSON.stringify({ kind: 'task.another_future_event', at: 2 })}\n`)
    await expect(current.nextDecision()).resolves.toBeDefined()
    await expect(current.nextDecision()).resolves.toBeDefined()

    const reports = (await current.log.events()).filter((event) =>
      event.kind === 'daemon.fault_observed' && event.operation === 'sibling log read' && event.message.includes('task.newer_build_event'),
    )
    expect(reports).toHaveLength(1)
    expect((await current.log.events()).filter((event) =>
      event.kind === 'daemon.fault_observed' && event.operation === 'sibling log read' && event.message.includes('task.another_future_event'),
    )).toHaveLength(1)
    expect((await current.log.events()).some((event) => event.kind === 'daemon.fault_observed' && event.operation === 'admission decision')).toBe(false)
  } finally {
    await current.close()
    await sibling.close()
    await rm(scratch, { recursive: true, force: true })
  }
})
