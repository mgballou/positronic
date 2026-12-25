import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { expect, it } from 'vitest'

import { absPath, agentName, clockFace, dollars, HELD_REASONS, instant, mins, paneId, percent, promptFor, queueView, ruleId, sourceId, taskId } from '../../../packages/deciding/src/index.js'
import { machineLocks } from '../../../packages/locks/src/index.js'
import { questions, readConfig, writeConfig } from '../../cli/src/install-config.js'
import { activeCapacityFor, boot } from '../src/main.js'
import type { BootDependencies } from '../src/main.js'
import { runExit } from '../src/exit-code.js'
import { claimDeferredPoolCap } from '../src/inputs.js'
import { trustCodexCwds } from './support/codex-trust.js'

const exec = promisify(execFile)
const tsx = fileURLToPath(new URL('../../../node_modules/.bin/tsx', import.meta.url))
const cliBin = fileURLToPath(new URL('../../cli/src/bin.ts', import.meta.url))

it('lets only one overlapping run claim a deferred pool-cap control', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-pool-cap-claim-'))
  try {
    const control = join(scratch, 'control')
    await mkdir(control)
    const path = join(control, 'one-pool-cap.json')
    await writeFile(path, '{}')
    const claims = await Promise.all([claimDeferredPoolCap(control, path), claimDeferredPoolCap(control, path)])
    expect(claims.sort()).toEqual([false, true])
    expect(await readdir(join(control, 'archive', 'deferred-pool-cap'))).toEqual(['one-pool-cap.json'])
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
})

async function makeDaemon(
  runId: string,
  dependencies: BootDependencies = {},
  extraEnv: Readonly<Record<string, string>> = {},
  laneRules: Partial<Awaited<ReturnType<typeof readConfig>>['lanes'][number]> = {},
) {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-daemon-inputs-'))
  const home = join(scratch, 'home')
  const folder = join(scratch, 'instance')
  const state = join(scratch, 'state')
  const control = join(state, 'positronic', 'nova', 'control')
  await mkdir(home)
  await mkdir(folder)
  await mkdir(control, { recursive: true })
  const answers = ['nova', folder, 'codex', '', '']
  const config = await questions(async () => answers.shift()!, home)
  config.lanes.push({ name: 'night', at: '23:00', until: '08:00', on: true, ...laneRules })
  await writeConfig(config)
  await trustCodexCwds(config.roots.codex, folder)
  const openSession = (extra: BootDependencies = dependencies, run = runId, lane = 'night') => boot(
    ['--config', folder, '--lane', lane, '--run', run],
    { HOME: home, XDG_STATE_HOME: state, ...extraEnv },
    { locks: machineLocks({ instance: config.name, root: join(state, 'positronic', 'machine', 'locks') }), ...extra },
  )
  return { scratch, home, state, folder, control, session: await openSession(), openSession }
}

it('applies one ordered answer and queue edit, then decides from the edited queue', async () => {
  const { scratch, folder, control, session } = await makeDaemon('inputs-run')
  try {
    const claim = (await session.log.events()).find((event) => event.kind === 'run.claimed')
    const started = await session.log.append({
      kind: 'run.started', at: session.now, origin: { kind: 'schedule' }, causedBy: claim?.id ?? null,
      deadline: null,
    })
    await session.log.append({
      kind: 'phase.entered', at: session.now, origin: { kind: 'schedule' }, causedBy: started.id,
      phase: 'armed', from: 'idle',
    })
    const answerPath = join(control, '001-recovery.json')
    const editPath = join(control, '002-queue-edit.json')
    await writeFile(answerPath, JSON.stringify({
      kind: 'recovery',
      runId: 'inputs-run',
      promptId: 'prompt-1',
      answers: 'the run is stuck',
      outcome: { kind: 'stuck', commands: [] },
    }))
    await writeFile(editPath, JSON.stringify({
      kind: 'add',
      runId: 'inputs-run',
      task: { id: 'new-task', budget: 1, minutes: 5, lock: null, cwd: folder, brief: 'Do the queued work.' },
      origin: { kind: 'human', via: 'cli' },
    }))

    const result = await session.readInputs()
    const events = await session.log.events()
    const inputEvents = events.filter((event) =>
      event.kind === 'control.received' || event.kind === 'control.rejected' ||
      event.kind === 'recovery.stuck' || event.kind === 'queue.edited',
    )

    expect(inputEvents.map((event) => event.kind)).toEqual([
      'control.received', 'recovery.stuck', 'control.received', 'queue.edited',
    ])
    expect(inputEvents[1]?.causedBy).toBe(inputEvents[0]?.id)
    expect(inputEvents[3]?.causedBy).toBe(inputEvents[2]?.id)
    expect(queueView(result.state).map((row) => row.task.id)).toEqual(['new-task'])
    expect(session.state.queue.map((task) => task.id)).toEqual(['new-task'])
    expect((await session.nextDecision()).phase).toBe('dispatching')
    await session.readInputs()
    expect((await session.log.events()).filter((event) =>
      event.kind === 'control.received' || event.kind === 'control.rejected' ||
      event.kind === 'recovery.stuck' || event.kind === 'queue.edited',
    )).toHaveLength(4)
  } finally {
    await session?.close()
    await rm(scratch, { recursive: true, force: true })
  }
})

it('updates a live pool cap through the CLI and records it in the owning run log', async () => {
  const { scratch, home, state, folder, session, openSession } = await makeDaemon('pool-cap-run')
  let secondSession: Awaited<ReturnType<typeof boot>> | undefined
  try {
    const raw = JSON.parse(await readFile(join(folder, 'positronic.config.json'), 'utf8')) as { pools?: Record<string, unknown> }
    raw.pools = { codex: { concurrency: 2 } }
    await writeFile(join(folder, 'positronic.config.json'), JSON.stringify(raw, null, 2))
    const { stdout } = await exec(tsx, [cliBin, 'pool-cap', '--folder', folder, '--lane', 'night', '--pool', 'codex', '--cap', '4', '--run', 'pool-cap-run'], {
      env: { ...process.env, HOME: home, XDG_STATE_HOME: state },
    })
    expect(stdout).toContain('Updated lanes[night].poolCaps.codex to 4; queued for pool-cap-run\'s run log. Regular runs use the new cap on the next admission tick')
    const result = await session.readInputs()
    const events = await session.log.events()
    const received = events.find((event) => event.kind === 'control.received')
    const changed = events.find((event) => event.kind === 'pool.cap_changed')

    expect(result.applied).toBe(1)
    expect(received).toMatchObject({ what: 'pool-cap-change' })
    expect(changed).toMatchObject({ pool: 'codex', lane: 'night', previous: 2, next: 4, origin: { kind: 'human', via: 'cli' } })
    expect(changed?.causedBy).toBe(received?.id)

    const configWithSecondLane = JSON.parse(await readFile(join(folder, 'positronic.config.json'), 'utf8')) as {
      lanes: Array<{ name: string; at: string; on: boolean }>
    }
    configWithSecondLane.lanes.push({ name: 'day', at: '08:00', on: true })
    await writeFile(join(folder, 'positronic.config.json'), JSON.stringify(configWithSecondLane, null, 2))
    secondSession = await openSession({ instanceClaim: 'shared' }, 'pool-cap-run-2', 'day')

    const builtIn = await exec(tsx, [cliBin, 'pool-cap', '--folder', folder, '--pool', 'agy', '--concurrency', '2'], {
      env: { ...process.env, HOME: home, XDG_STATE_HOME: state },
    })
    expect(builtIn.stdout).toContain('Updated pools.agy.concurrency to 2; queued for a daemon run log.')
    expect((await readConfig(folder)).pools?.['agy']?.concurrency).toBe(2)
    const [firstRead, secondRead] = await Promise.all([session.readInputs(), secondSession.readInputs()])
    const logs = [session.log, secondSession.log]
    const readCapChanges = async () => (await Promise.all(logs.map((log) => log.events())))
      .flat().filter((event) => event.kind === 'pool.cap_changed')
    const capChanges = await readCapChanges()
    expect(firstRead.applied + secondRead.applied).toBe(1)
    // Either session may take the deferred change, so it is counted across both logs.
    expect(capChanges).toHaveLength(2)
    expect(capChanges.filter((event) => event.kind === 'pool.cap_changed' && event.pool === 'agy')).toMatchObject([
      { pool: 'agy', previous: 1, next: 2 },
    ])

    await expect(exec(tsx, [cliBin, 'pool-cap', '--folder', folder, '--lane', 'night', '--pool', 'codex', '--cap', '-1', '--run', 'pool-cap-run'], {
      env: { ...process.env, HOME: home, XDG_STATE_HOME: state },
    })).rejects.toMatchObject({ code: 2 })
    expect((await readConfig(folder)).lanes.find((item) => item.name === 'night')?.poolCaps?.['codex']).toBe(4)
    expect(await readCapChanges()).toHaveLength(capChanges.length)
    await exec(tsx, [cliBin, 'pool-cap', '--folder', folder, '--lane', 'night', '--pool', 'codex', '--cap', '0', '--run', 'pool-cap-run'], {
      env: { ...process.env, HOME: home, XDG_STATE_HOME: state },
    })
    await session.readInputs()
    expect((await session.log.events()).filter((event) => event.kind === 'pool.cap_changed').at(-1))
      .toMatchObject({ pool: 'codex', lane: 'night', previous: 4, next: 0 })
  } finally {
    await Promise.all([session?.close(), secondSession?.close()])
    await rm(scratch, { recursive: true, force: true })
  }
})

it('admits an explicit pool concurrency above the scheduler default', async () => {
  const { scratch, folder, control, session, openSession } = await makeDaemon('pool-admission-run')
  try {
    const config = JSON.parse(await readFile(join(folder, 'positronic.config.json'), 'utf8')) as {
      pools?: Record<string, unknown>
      lanes: Array<{ name: string; concurrency?: number }>
    }
    config.pools = { codex: { concurrency: 4 } }
    const lane = config.lanes.find((candidate) => candidate.name === 'night')
    if (lane === undefined) throw new Error('night lane missing')
    lane.concurrency = 4
    await writeFile(join(folder, 'positronic.config.json'), JSON.stringify(config, null, 2))
    await session.close()

    const reopened = await openSession()
    try {
      const claim = (await reopened.log.events()).find((event) => event.kind === 'run.claimed')
      const started = await reopened.log.append({
        kind: 'run.started', at: reopened.now, origin: { kind: 'schedule' }, causedBy: claim?.id ?? null, deadline: null,
      })
      await reopened.log.append({
        kind: 'phase.entered', at: reopened.now, origin: { kind: 'schedule' }, causedBy: started.id,
        phase: 'armed', from: 'idle',
      })
      for (let index = 0; index < 4; index += 1) {
        await writeFile(join(control, `pool-task-${index}.json`), JSON.stringify({
          kind: 'add',
          runId: 'pool-admission-run',
          task: {
            id: `task-${index}`, budget: 1, minutes: 5, lock: null, cwd: folder, brief: 'Run this task.',
            agent: { kind: 'codex', pool: 'codex' },
          },
          origin: { kind: 'human', via: 'cli' },
        }))
      }
      await reopened.readInputs()
      const proposed = await reopened.nextDecision()
      const admitted = await reopened.admit(proposed)

      expect(admitted.commands.filter((command) => command.kind === 'start-task')).toHaveLength(4)
    } finally {
      await reopened.close()
    }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
})

it('filters stale parent-pool readings at the daemon decision boundary and records the refusal', async () => {
  const staleReading = async () => ({ kind: 'reading' as const, percent: 12, readAt: instant(0), resetsAt: instant(86_400_000) })
  const { scratch, folder, control, session, openSession } = await makeDaemon('admission-run', { readPoolBudget: staleReading })
  try {
    const configText = await import('node:fs/promises').then(({ readFile }) => readFile(join(folder, 'positronic.config.json'), 'utf8'))
    const config = JSON.parse(configText) as { pools?: Record<string, unknown>; lanes: Array<{ name: string; familyCaps?: Record<string, number> }> }
    config.pools = {
      codex: { concurrency: 2, parent: 'shared' },
      shared: { concurrency: 2, budget: { shape: 'window', ceilingPct: 95 } },
    }
    const lane = config.lanes.find((candidate) => candidate.name === 'night')
    if (lane === undefined) throw new Error('night lane missing')
    lane.familyCaps = { sonnet: 1 }
    await (await import('node:fs/promises')).writeFile(join(folder, 'positronic.config.json'), JSON.stringify(config, null, 2))
    await session.close()

    const reopened = await openSession()
    try {
      const claim = (await reopened.log.events()).find((event) => event.kind === 'run.claimed')
      const started = await reopened.log.append({
        kind: 'run.started', at: reopened.now, origin: { kind: 'schedule' }, causedBy: claim?.id ?? null, deadline: null,
      })
      await reopened.log.append({
        kind: 'phase.entered', at: reopened.now, origin: { kind: 'schedule' }, causedBy: started.id,
        phase: 'armed', from: 'idle',
      })
      await writeFile(join(control, '001-queue-edit.json'), JSON.stringify({
        kind: 'add',
        runId: 'admission-run',
        task: { id: 'stale-task', budget: 1, minutes: 5, lock: null, cwd: folder, brief: 'check admission', agent: { kind: 'codex', model: 'sonnet-4', pool: 'codex' } },
        origin: { kind: 'human', via: 'cli' },
      }))
      await reopened.readInputs()

      const decision = await reopened.nextDecision()
      expect(decision.commands.some((command) => command.kind === 'start-task')).toBe(false)
      expect((await reopened.log.events()).some((event) => event.kind === 'queue.rowRefused' && event.row === 'stale-task' && event.why === 'pool-reading-stale')).toBe(true)
    } finally {
      await reopened.close()
    }
  } finally {
    await session.close()
    await rm(scratch, { recursive: true, force: true })
  }
})

it('applies a family cap to a concrete provider model id', async () => {
  const { scratch, folder, control, session, openSession } = await makeDaemon('family-admission-run')
  try {
    const configText = await import('node:fs/promises').then(({ readFile }) => readFile(join(folder, 'positronic.config.json'), 'utf8'))
    const config = JSON.parse(configText) as { lanes: Array<{ name: string; familyCaps?: Record<string, number> }> }
    const lane = config.lanes.find((candidate) => candidate.name === 'night')
    if (lane === undefined) throw new Error('night lane missing')
    lane.familyCaps = { luna: 0 }
    await (await import('node:fs/promises')).writeFile(join(folder, 'positronic.config.json'), JSON.stringify(config, null, 2))
    await session.close()

    const reopened = await openSession()
    try {
      const claim = (await reopened.log.events()).find((event) => event.kind === 'run.claimed')
      const started = await reopened.log.append({
        kind: 'run.started', at: reopened.now, origin: { kind: 'schedule' }, causedBy: claim?.id ?? null, deadline: null,
      })
      await reopened.log.append({
        kind: 'phase.entered', at: reopened.now, origin: { kind: 'schedule' }, causedBy: started.id,
        phase: 'armed', from: 'idle',
      })
      await writeFile(join(control, '001-queue-edit.json'), JSON.stringify({
        kind: 'add',
        runId: 'family-admission-run',
        task: { id: 'luna-task', budget: 1, minutes: 5, lock: null, cwd: folder, brief: 'check the model family', agent: { kind: 'codex', model: 'gpt-6-luna', pool: 'codex' } },
        origin: { kind: 'human', via: 'cli' },
      }))
      await reopened.readInputs()

      const decision = await reopened.nextDecision()
      expect(decision.commands.some((command) => command.kind === 'start-task')).toBe(false)
      expect((await reopened.log.events()).some((event) => event.kind === 'queue.rowRefused' && event.row === 'luna-task' && event.why === 'at-the-family-cap')).toBe(true)
    } finally {
      await reopened.close()
    }
  } finally {
    await session.close()
    await rm(scratch, { recursive: true, force: true })
  }
})

it('uses the current Claude window reading when its pool has no custom reader', async () => {
  const { scratch, folder, control, session, openSession } = await makeDaemon('claude-window-admission-run')
  try {
    const configText = await import('node:fs/promises').then(({ readFile }) => readFile(join(folder, 'positronic.config.json'), 'utf8'))
    const config = JSON.parse(configText) as { pools?: Record<string, unknown>; seeds: { rate: number; ceiling: number } }
    config.pools = { claude: { concurrency: 2, budget: { shape: 'window', ceilingPct: 95 } } }
    config.seeds.ceiling = 85
    await (await import('node:fs/promises')).writeFile(join(folder, 'positronic.config.json'), JSON.stringify(config, null, 2))
    await session.close()

    const reopened = await openSession()
    try {
      const claim = (await reopened.log.events()).find((event) => event.kind === 'run.claimed')
      const started = await reopened.log.append({
        kind: 'run.started', at: reopened.now, origin: { kind: 'schedule' }, causedBy: claim?.id ?? null, deadline: null,
      })
      await reopened.log.append({
        kind: 'phase.entered', at: reopened.now, origin: { kind: 'schedule' }, causedBy: started.id,
        phase: 'armed', from: 'idle',
      })
      await writeFile(join(control, '001-queue-edit.json'), JSON.stringify({
        kind: 'add',
        runId: 'claude-window-admission-run',
        task: { id: 'claude-window-task', budget: 1, minutes: 5, lock: null, cwd: folder, brief: 'check Claude admission', agent: { kind: 'claude', model: 'claude-sonnet-4', pool: 'claude' } },
        origin: { kind: 'human', via: 'cli' },
      }))
      await reopened.readInputs()
      const now = Date.now()
      const resetFace = new Intl.DateTimeFormat('en-US', {
        timeZone: String(reopened.state.zone), hour: 'numeric', minute: '2-digit', hour12: true,
      }).format(now + 60 * 60_000).replace(/\s/g, '').toLowerCase()
      await reopened.log.append({
        kind: 'window.read', at: instant(now),
        readings: [{
          kind: 'reading', percent: percent(20), resetFace: clockFace(resetFace), readAt: instant(now),
          source: paneId('w1:p1'), paneState: 'working', instrument: 'payload', weekPercent: null,
        }],
      })

      const decision = await reopened.nextDecision()
      expect(decision.commands).toContainEqual(expect.objectContaining({ kind: 'start-task', task: 'claude-window-task' }))
      expect((await reopened.log.events()).some((event) => event.kind === 'queue.rowRefused' && event.row === 'claude-window-task')).toBe(false)
    } finally {
      await reopened.close()
    }
  } finally {
    await session.close()
    await rm(scratch, { recursive: true, force: true })
  }
})

it('maps active family usage through the claimed lane rather than the recap title', async () => {
  const { scratch, folder, session } = await makeDaemon('family-active-admission-run')
  try {
    const configText = await import('node:fs/promises').then(({ readFile }) => readFile(join(folder, 'positronic.config.json'), 'utf8'))
    const config = JSON.parse(configText) as { lanes: Array<{ name: string; familyCaps?: Record<string, number> }> }
    const lane = config.lanes.find((candidate) => candidate.name === 'night')
    if (lane === undefined) throw new Error('night lane missing')
    lane.familyCaps = { luna: 1 }
    await (await import('node:fs/promises')).writeFile(join(folder, 'positronic.config.json'), JSON.stringify(config, null, 2))
    const { readConfig } = await import('../../cli/src/install-config.js')
    const laneConfig = await readConfig(folder)
    const activeTask = {
      id: taskId('active-luna'), budget: dollars(1), minutes: mins(5), lock: null,
      brief: 'hold the Luna slot', agent: { kind: 'codex' as const, model: 'gpt-6-luna', pool: 'codex' },
    }
    const state = {
      ...session.state,
      title: 'probe-1',
      lane: session.state.lane,
      running: [{ task: activeTask, pane: paneId('w2:p1'), since: instant(Date.now()), pool: 'codex' }],
    }

    expect(activeCapacityFor(state, laneConfig))
      .toEqual([{ poolChain: ['codex'], family: 'luna' }])
  } finally {
    await session.close()
    await rm(scratch, { recursive: true, force: true })
  }
})

it('refuses stale native Codex session readings at the decision boundary', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-daemon-codex-admission-'))
  const codexHome = join(scratch, 'codex')
  const sessions = join(codexHome, 'sessions', '2026', '11', '02')
  await mkdir(sessions, { recursive: true })
  const fixture = await makeDaemon('native-codex-admission-run', {}, { CODEX_HOME: codexHome })
  try {
    const configText = await import('node:fs/promises').then(({ readFile }) => readFile(join(fixture.folder, 'positronic.config.json'), 'utf8'))
    const config = JSON.parse(configText) as { pools?: Record<string, unknown> }
    config.pools = { codex: { concurrency: 2, budget: { shape: 'window', ceilingPct: 95 } } }
    await (await import('node:fs/promises')).writeFile(join(fixture.folder, 'positronic.config.json'), JSON.stringify(config, null, 2))
    await fixture.session.close()

    const now = Date.now()
    await writeFile(join(sessions, 'rollout-codex.jsonl'), JSON.stringify({
      timestamp: new Date(now - 16 * 60_000).toISOString(),
      payload: {
        type: 'token_count',
        rate_limits: {
          primary: { used_percent: 12, window_minutes: 300, resets_at: Math.floor(now / 1000) + 3_600 },
          secondary: { used_percent: 99, window_minutes: 10_080, resets_at: Math.floor(now / 1000) + 604_800 },
        },
      },
    }) + '\n')

    const reopened = await fixture.openSession()
    try {
      const claim = (await reopened.log.events()).find((event) => event.kind === 'run.claimed')
      const started = await reopened.log.append({
        kind: 'run.started', at: reopened.now, origin: { kind: 'schedule' }, causedBy: claim?.id ?? null, deadline: null,
      })
      await reopened.log.append({
        kind: 'phase.entered', at: reopened.now, origin: { kind: 'schedule' }, causedBy: started.id,
        phase: 'armed', from: 'idle',
      })
      await writeFile(join(fixture.control, '001-queue-edit.json'), JSON.stringify({
        kind: 'add',
        runId: fixture.session.run,
        task: { id: 'over-weekly-codex', budget: 1, minutes: 5, lock: null, cwd: fixture.folder, brief: 'check both Codex windows', agent: { kind: 'codex', model: 'sonnet-4', pool: 'codex' } },
        origin: { kind: 'human', via: 'cli' },
      }))
      await reopened.readInputs()

      const decision = await reopened.nextDecision()
      expect(decision.commands.some((command) => command.kind === 'start-task')).toBe(false)
      expect((await reopened.log.events()).some((event) => event.kind === 'queue.rowRefused' && event.row === 'over-weekly-codex' && event.why === 'pool-reading-stale')).toBe(true)
    } finally {
      await reopened.close()
    }
  } finally {
    await fixture.session.close()
    await rm(fixture.scratch, { recursive: true, force: true })
    await rm(scratch, { recursive: true, force: true })
  }
})

it('records a recovery answer without promptId as refused', async () => {
  const { scratch, control, session } = await makeDaemon('invalid-inputs-run')
  try {
    await writeFile(join(control, '001-missing-prompt-id.json'), JSON.stringify({
      kind: 'recovery',
      runId: 'invalid-inputs-run',
      answers: 'the run is stuck',
      outcome: { kind: 'stuck', commands: [] },
    }))

    await session.readInputs()

    const event = (await session.log.events()).find((candidate) => candidate.kind === 'control.rejected')
    expect(event).toMatchObject({ kind: 'control.rejected', path: join(control, '001-missing-prompt-id.json') })
    expect((await session.log.events()).some((candidate) => candidate.kind === 'recovery.stuck')).toBe(false)
  } finally {
    await session?.close()
    await rm(scratch, { recursive: true, force: true })
  }
})

it('completes a received recovery after restarting between receipt and application', async () => {
  const { scratch, control, session: initial, openSession } = await makeDaemon('restart-inputs-run')
  let session = initial
  try {
    const answerPath = join(control, '001-recovery.json')
    await writeFile(answerPath, JSON.stringify({
      kind: 'recovery', runId: 'restart-inputs-run', promptId: 'prompt-1',
      answers: 'the run is stuck', outcome: { kind: 'stuck', commands: [] },
    }))
    const previous = (await session.log.events()).at(-1)
    await session.log.append({
      kind: 'control.received', path: absPath(answerPath), what: 'recovery', at: session.now,
      origin: { kind: 'source', source: sourceId('control') }, causedBy: previous?.id ?? null,
    })

    await session.close()
    session = await openSession()
    await session.readInputs()

    const events = await session.log.events()
    const receipt = events.find((event) => event.kind === 'control.received' && event.path === answerPath)
    const applied = events.find((event) => event.kind === 'recovery.stuck')
    expect(receipt).toBeDefined()
    expect(applied?.causedBy).toBe(receipt?.id)
    expect(events.filter((event) => event.kind === 'control.received' && event.path === answerPath)).toHaveLength(1)
  } finally {
    await session.close()
    await rm(scratch, { recursive: true, force: true })
  }
})

it('leaves a control file for another run on disk, logs it foreign once, and lets that run apply it', async () => {
  const { scratch, control, session: reading, openSession } = await makeDaemon('reading-run')
  let owning: Awaited<ReturnType<typeof openSession>> | undefined
  try {
    const path = join(control, '001-ground.json')
    await writeFile(path, JSON.stringify({
      kind: 'control', verb: 'ground', runId: 'owning-run', origin: { kind: 'human', via: 'cli' },
    }))

    await expect(reading.readInputs()).resolves.toMatchObject({ applied: 0, refused: 1 })
    await expect(reading.readInputs()).resolves.toMatchObject({ applied: 0, refused: 0 })
    const foreign = (await reading.log.events()).filter((event) => event.kind === 'control.foreign')
    expect(foreign).toEqual([expect.objectContaining({ path, fileRunId: 'owning-run', readingRunId: 'reading-run' })])
    expect((await reading.log.events()).some((event) =>
      event.kind === 'control.received' || event.kind === 'run.grounded')).toBe(false)
    expect(await readFile(path, 'utf8')).toContain('owning-run')

    await reading.close()
    owning = await openSession(undefined, 'owning-run')
    await expect(owning.readInputs()).resolves.toMatchObject({ applied: 1, refused: 0 })
    const events = await owning.log.events()
    const received = events.find((event) => event.kind === 'control.received' && event.path === path)
    expect(events.find((event) => event.kind === 'run.grounded')?.causedBy).toBe(received?.id)
    expect(events.some((event) => event.kind === 'control.foreign')).toBe(false)
  } finally {
    await (owning ?? reading).close()
    await rm(scratch, { recursive: true, force: true })
  }
})

it('moves the cutoff of the run a run-until record names, and a restart keeps it', async () => {
  const { scratch, control, session, openSession } = await makeDaemon('until-run')
  let open = session
  try {
    const until = Number(session.now) + 3_600_000
    await writeFile(join(control, '001-run-until.json'), JSON.stringify({
      kind: 'run-until', runId: 'until-run', origin: { kind: 'human', via: 'cli' }, until: new Date(until).toISOString(),
    }))
    await expect(session.readInputs()).resolves.toMatchObject({ applied: 1, refused: 0 })
    expect(session.state.deadline).toBe(until)
    expect((await session.log.events()).filter((event) => event.kind === 'run.until_set')).toEqual([expect.objectContaining({ until })])
    await session.close()
    open = await openSession(undefined, 'until-run')
    expect(open.state.deadline).toBe(until)
  } finally {
    await open.close()
    await rm(scratch, { recursive: true, force: true })
  }
})

it('refuses a recap receipt for this run instead of publishing a recap it never asked for', async () => {
  const { scratch, control, session } = await makeDaemon('receipt-run')
  try {
    const path = join(control, '001-receipt.json')
    await writeFile(path, JSON.stringify({
      kind: 'receipt', runId: 'receipt-run', recap: 'nightly recap', receipt: { kind: 'published' },
    }))
    const before = session.state

    await expect(session.readInputs()).resolves.toMatchObject({ applied: 0, refused: 1 })

    const events = await session.log.events()
    expect(events.filter((event) => event.kind === 'control.received' && event.path === path))
      .toEqual([expect.objectContaining({ what: 'receipt' })])
    expect(events.some((event) => event.kind.startsWith('recap.'))).toBe(false)
    expect(session.state.recap).toEqual(before.recap)
    expect(session.state.publishing).toEqual(before.publishing)
    expect(events.filter((event) => event.kind === 'control.rejected' && event.path === path)).toHaveLength(1)

    await expect(session.readInputs()).resolves.toMatchObject({ applied: 0, refused: 0 })
    expect((await session.log.events()).filter((event) => event.kind === 'control.rejected')).toHaveLength(1)
  } finally {
    await session.close()
    await rm(scratch, { recursive: true, force: true })
  }
})

type RecapSession = Awaited<ReturnType<typeof makeDaemon>>['session']

/** What a run in `Reporting` has logged by the time the agent answers: its own local page, then `build-recap`. */
async function askForRecap(session: RecapSession, localPath = '/scratch/recaps/receipt-run.json'): Promise<void> {
  const core = { kind: 'core', rule: ruleId('daemon-finish-work') } as const
  await session.log.append({
    kind: 'recap.publishing', recap: session.state.title, at: session.now, origin: core, causedBy: null,
  })
  await session.log.append({
    kind: 'recap.published', recap: session.state.title, at: session.now, origin: core, causedBy: null,
    receipt: { kind: 'local-only', localPath: absPath(localPath), why: 'The daemon keeps recaps local.' },
  })
  await session.log.append({
    kind: 'prompt.sent', prompt: 'build-recap', to: agentName('nova'), slots: {},
    at: session.now, origin: core, causedBy: null,
  })
}

it.each(['published', 'local-only'] as const)('accepts a %s receipt for a recap this run asked for', async (said) => {
  const { scratch, control, session } = await makeDaemon('receipt-run')
  try {
    await askForRecap(session)
    const path = join(control, '001-receipt.json')
    await writeFile(path, JSON.stringify({
      kind: 'receipt', runId: 'receipt-run', recap: session.state.title, receipt: { kind: said },
    }))

    await expect(session.readInputs()).resolves.toMatchObject({ applied: 1, refused: 0 })

    const events = await session.log.events()
    const received = events.find((event) => event.kind === 'control.received' && event.path === path)
    const answered = events.filter((event) => event.kind === 'recap.published' && event.causedBy === received?.id)
    expect(answered).toEqual([expect.objectContaining({
      recap: session.state.title, receipt: expect.objectContaining({ kind: said, localPath: '/scratch/recaps/receipt-run.json' }),
    })])
    expect(events.some((event) => event.kind === 'control.rejected')).toBe(false)
    expect(session.state.recap).toMatchObject({ answered: true, delivered: said === 'published' })

    await expect(session.readInputs()).resolves.toMatchObject({ applied: 0, refused: 0 })
    expect((await session.log.events()).filter((event) => event.kind === 'recap.published')).toHaveLength(2)
  } finally {
    await session.close()
    await rm(scratch, { recursive: true, force: true })
  }
})

it('ends a reporting run at once when a person answers the recap through `positronic answer`', async () => {
  const { scratch, home, state, control, session } = await makeDaemon('receipt-run')
  try {
    const schedule = { kind: 'schedule' } as const
    const claim = (await session.log.events()).find((event) => event.kind === 'run.claimed')
    const started = await session.log.append({
      kind: 'run.started', at: session.now, origin: schedule, causedBy: claim?.id ?? null, deadline: null,
    })
    await session.log.append({
      kind: 'phase.entered', at: session.now, origin: schedule, causedBy: started.id, phase: 'reporting', from: 'settling',
    })
    await askForRecap(session)
    await session.readInputs()
    expect((await session.nextDecision()).phase).toBe('reporting')

    const file = join(scratch, 'receipt.json')
    await writeFile(file, JSON.stringify({
      kind: 'receipt', runId: 'receipt-run', recap: session.state.title, receipt: { kind: 'local-only' },
    }))
    await exec(tsx, [cliBin, 'answer', '--file', file, '--instance', 'nova'], {
      env: { ...process.env, HOME: home, XDG_STATE_HOME: state },
    })
    expect(await readdir(control)).toHaveLength(1)

    await expect(session.readInputs()).resolves.toMatchObject({ applied: 1, refused: 0 })
    expect((await session.nextDecision()).phase).toBe('idle')
  } finally {
    await session.close()
    await rm(scratch, { recursive: true, force: true })
  }
})

it.each(['answer', 'malformed', 'resumed'] as const)('ends unfinished after stuck recovery via %s and a recap receipt', async (cause) => {
  const run = 'stuck-receipt-run'
  const { scratch, control, session: initial, openSession } = await makeDaemon(run)
  let session = initial
  try {
    const origin = { kind: 'schedule' } as const
    const base = { at: session.now, origin, causedBy: null }
    await session.log.append({ ...base, kind: 'run.started', deadline: null })
    await session.log.append({ ...base, kind: 'phase.entered', from: 'degraded', phase: 'escalating' })
    const escalation = await session.log.append({ ...base, kind: 'fault.escalated', prompt: 'recover-unknown-state' })
    if (cause !== 'malformed') {
      await writeFile(join(control, '001-recovery.json'), JSON.stringify({
        kind: 'recovery', runId: run, promptId: escalation.id,
        answers: 'The run needs help.', outcome: { kind: 'stuck', commands: [] },
      }))
    } else {
      for (const file of ['first.json', 'second.json']) {
        await session.log.append({
          ...base, kind: 'fault.raised',
          fault: { kind: 'control-malformed', path: absPath(join(control, file)), detail: 'Invalid JSON' },
        })
      }
    }
    await session.readInputs()
    expect((await session.nextDecision()).phase).toBe('stuck')
    expect((await session.nextDecision()).phase).toBe('reporting')
    if (cause === 'resumed') {
      await session.close()
      session = await openSession()
    }
    await askForRecap(session)
    await writeFile(join(control, '003-receipt.json'), JSON.stringify({
      kind: 'receipt', runId: run, recap: session.state.title, receipt: { kind: 'local-only' },
    }))
    await session.readInputs()
    expect((await session.nextDecision()).phase).toBe('idle')
    const events = await session.log.events()
    expect(runExit(events)).toBe(4)
    expect(events.find(event => event.kind === 'run.ended')).toMatchObject({ outcome: 'stuck' })
  } finally {
    await session.close()
    await rm(scratch, { recursive: true, force: true })
  }
})

it('refuses a receipt that names a different recap than the one this run asked for', async () => {
  const { scratch, control, session } = await makeDaemon('receipt-run')
  try {
    await askForRecap(session)
    const path = join(control, '001-receipt.json')
    await writeFile(path, JSON.stringify({
      kind: 'receipt', runId: 'receipt-run', recap: 'some other recap', receipt: { kind: 'published' },
    }))

    await expect(session.readInputs()).resolves.toMatchObject({ applied: 0, refused: 1 })

    const events = await session.log.events()
    expect(events.filter((event) => event.kind === 'recap.published')).toHaveLength(1)
    expect(events.filter((event) => event.kind === 'control.rejected' && event.path === path)).toHaveLength(1)
    expect(session.state.recap).toMatchObject({ answered: false, delivered: false })
  } finally {
    await session.close()
    await rm(scratch, { recursive: true, force: true })
  }
})

it('refuses a receipt when the run never asked for a recap, even with a local page written', async () => {
  const { scratch, control, session } = await makeDaemon('receipt-run')
  try {
    const core = { kind: 'core', rule: ruleId('daemon-finish-work') } as const
    await session.log.append({
      kind: 'recap.published', recap: session.state.title, at: session.now, origin: core, causedBy: null,
      receipt: { kind: 'local-only', localPath: absPath('/scratch/recaps/receipt-run.json'), why: 'The daemon keeps recaps local.' },
    })
    await writeFile(join(control, '001-receipt.json'), JSON.stringify({
      kind: 'receipt', runId: 'receipt-run', recap: session.state.title, receipt: { kind: 'published' },
    }))

    await expect(session.readInputs()).resolves.toMatchObject({ applied: 0, refused: 1 })
    expect(session.state.recap).toMatchObject({ answered: false, delivered: false })
  } finally {
    await session.close()
    await rm(scratch, { recursive: true, force: true })
  }
})

it('accepts a recovered answer with validated commands', async () => {
  const { scratch, control, session } = await makeDaemon('recovered-inputs-run')
  try {
    await writeFile(join(control, '001-recovery.json'), JSON.stringify({
      kind: 'recovery', runId: 'recovered-inputs-run', promptId: 'prompt-1',
      answers: 'continue with no queued tasks',
      outcome: { kind: 'recovered', commands: [{ kind: 'requeue', tasks: [] }] },
    }))

    await session.readInputs()

    const events = await session.log.events()
    expect(events.find((event) => event.kind === 'recovery.accepted')).toMatchObject({
      kind: 'recovery.accepted', commands: [{ kind: 'requeue', tasks: [] }],
      what: 'continue with no queued tasks', answers: 'prompt-1',
    })
    expect(events.some((event) => event.kind === 'recovery.rejected')).toBe(false)
  } finally {
    await session.close()
    await rm(scratch, { recursive: true, force: true })
  }
})

it('accepts the hold the recovery prompt shows, for every reason it lists', async () => {
  const shown = /\{ "kind": "hold-until", "at": (\d+), "why": "<one of ([^>]+)>" \}/.exec(promptFor('recover-unknown-state').body)
  expect(shown, 'the recovery prompt shows a hold').not.toBeNull()
  expect(shown![2]!.split(', ')).toEqual([...HELD_REASONS])
  for (const [i, why] of HELD_REASONS.entries()) {
    const run = `shown-hold-run-${i}`
    const { scratch, control, session } = await makeDaemon(run)
    try {
      const command = JSON.parse(shown![0].replace(/"<one of [^>]+>"/, JSON.stringify(why))) as unknown
      await writeFile(join(control, '001-recovery.json'), JSON.stringify({
        kind: 'recovery', runId: run, promptId: 'prompt-1', answers: 'hold for the window',
        outcome: { kind: 'recovered', commands: [command] },
      }))

      await session.readInputs()

      const events = await session.log.events()
      expect(events.some((event) => event.kind === 'control.rejected'), why).toBe(false)
      expect(events.find((event) => event.kind === 'recovery.accepted'), why).toMatchObject({
        commands: [{ kind: 'hold-until', at: Number(shown![1]), why }],
      })
    } finally {
      await session.close()
      await rm(scratch, { recursive: true, force: true })
    }
  }
})

it('reads an ISO hold-until instant as epoch milliseconds and logs the value it read', async () => {
  const { scratch, control, session } = await makeDaemon('iso-hold-run')
  try {
    await writeFile(join(control, '001-recovery.json'), JSON.stringify({
      kind: 'recovery', runId: 'iso-hold-run', promptId: 'prompt-1', answers: 'hold until the window opens',
      outcome: { kind: 'recovered', commands: [{ kind: 'hold-until', at: '2026-09-20T03:00:00+02:00', why: 'window-full' }] },
    }))

    await session.readInputs()

    const events = await session.log.events()
    const receipt = events.find((event) => event.kind === 'control.received')
    const accepted = events.find((event) => event.kind === 'recovery.accepted')
    expect(events.some((event) => event.kind === 'control.rejected')).toBe(false)
    expect(accepted).toMatchObject({ commands: [{ kind: 'hold-until', at: Date.parse('2026-09-20T01:00:00Z'), why: 'window-full' }] })
    expect(accepted?.causedBy).toBe(receipt?.id)
  } finally {
    await session.close()
    await rm(scratch, { recursive: true, force: true })
  }
})

it('refuses recovered commands whose domain values are invalid', async () => {
  const { scratch, control, session } = await makeDaemon('invalid-command-run')
  try {
    await writeFile(join(control, '001-recovery.json'), JSON.stringify({
      kind: 'recovery', runId: 'invalid-command-run', promptId: 'prompt-1',
      answers: 'resume', outcome: { kind: 'recovered', commands: [{ kind: 'wake', prompt: 'made-up-prompt' }] },
    }))

    await session.readInputs()

    const events = await session.log.events()
    expect(events.some((event) => event.kind === 'control.rejected')).toBe(true)
    expect(events.some((event) => event.kind === 'recovery.accepted')).toBe(false)
  } finally {
    await session.close()
    await rm(scratch, { recursive: true, force: true })
  }
})

it('refuses padded recovery identifiers without throwing after receipt', async () => {
  const { scratch, control, session } = await makeDaemon('padded-command-run')
  try {
    await writeFile(join(control, '001-recovery.json'), JSON.stringify({
      kind: 'recovery', runId: 'padded-command-run', promptId: 'prompt-1', answers: 'resume',
      outcome: { kind: 'recovered', commands: [{ kind: 'adopt', task: ' task ', pane: 'pane-1' }] },
    }))

    await expect(session.readInputs()).resolves.toMatchObject({ refused: 1 })

    const events = await session.log.events()
    expect(events.some((event) => event.kind === 'control.rejected')).toBe(true)
    expect(events.some((event) => event.kind === 'recovery.accepted')).toBe(false)
  } finally {
    await session.close()
    await rm(scratch, { recursive: true, force: true })
  }
})

type DaemonEvent = Awaited<ReturnType<Awaited<ReturnType<typeof boot>>['log']['events']>>[number]

const addDrop = (id: string, cwd: string, run: string): string => JSON.stringify({
  kind: 'add',
  runId: run,
  task: { id, budget: 1, minutes: 5, lock: null, cwd, brief: 'Do the queued work.' },
  origin: { kind: 'human', via: 'cli' },
})

const atPath = (events: readonly DaemonEvent[], kind: DaemonEvent['kind'], path: string): number =>
  events.filter((event) => event.kind === kind && 'path' in event && event.path === path).length

it('refuses one control drop that does not parse and reads the next', async () => {
  const { scratch, folder, control, session } = await makeDaemon('bad-drop-run')
  try {
    const bad = join(control, '001-bad.json')
    const add = join(control, '002-add.json')
    await writeFile(bad, '{')
    await writeFile(add, addDrop('after-bad', folder, 'bad-drop-run'))

    await session.readInputs()
    await session.readInputs()

    const events = await session.log.events()
    expect(events.filter((event) => event.kind === 'control.rejected')).toEqual([
      expect.objectContaining({ kind: 'control.rejected', path: bad, detail: 'invalid JSON' }),
    ])
    expect(atPath(events, 'control.received', add)).toBe(1)
    expect(atPath(events, 'control.received', bad)).toBe(0)
    expect(events.filter((event) => event.kind === 'queue.edited')).toHaveLength(1)
    expect(queueView(session.state).map((row) => row.task.id)).toEqual(['after-bad'])
    expect(events.some((event) => event.kind === 'fault.raised')).toBe(false)
  } finally {
    await session.close()
    await rm(scratch, { recursive: true, force: true })
  }
})

/** Two live runs of one instance, on two lanes, reading one control folder. */
async function makeTwoLanes() {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-daemon-two-lanes-'))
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
  config.lanes.push({ name: 'noon', at: '11:00', until: '14:00', on: true })
  await writeConfig(config)
  const open = (lane: string, run: string) => boot(
    ['--config', folder, '--lane', lane, '--run', run],
    { HOME: home, XDG_STATE_HOME: state },
    { instanceClaim: 'shared', locks: machineLocks({ instance: config.name, root: join(state, 'positronic', 'machine', 'locks') }) },
  )
  return { scratch, control, open }
}

for (const first of ['night', 'noon'] as const) {
  it(`leaves another live run's control files for it, with ${first} reading first`, async () => {
    const { scratch, control, open } = await makeTwoLanes()
    const sessions: Array<Awaited<ReturnType<typeof boot>>> = []
    try {
      const night = await open('night', 'night-run')
      sessions.push(night)
      const noon = await open('noon', 'noon-run')
      sessions.push(noon)
      const stop = join(control, '001-stop.json')
      const recovery = join(control, '002-recovery.json')
      const malformed = join(control, '003-malformed.json')
      await writeFile(stop, JSON.stringify({ kind: 'control', verb: 'stop', origin: { kind: 'human', via: 'cli' }, runId: 'noon-run' }))
      await writeFile(recovery, JSON.stringify({
        kind: 'recovery', runId: 'noon-run', promptId: 'prompt-1',
        answers: 'the run is stuck', outcome: { kind: 'stuck', commands: [] },
      }))
      await writeFile(malformed, JSON.stringify({ kind: 'recovery', runId: 'noon-run' }))

      const order = first === 'night' ? [night, noon] : [noon, night]
      for (const session of order) await session.readInputs()

      const nightEvents = await night.log.events()
      expect(atPath(nightEvents, 'control.foreign', stop)).toBe(1)
      expect(atPath(nightEvents, 'control.foreign', recovery)).toBe(1)
      expect(nightEvents.find((event) => event.kind === 'control.foreign' && event.path === stop))
        .toMatchObject({ fileRunId: 'noon-run', readingRunId: 'night-run' })
      expect(atPath(nightEvents, 'control.received', stop) + atPath(nightEvents, 'control.received', recovery)).toBe(0)
      expect(atPath(nightEvents, 'control.rejected', malformed)).toBe(1)
      expect(nightEvents.some((event) => event.kind === 'fault.raised')).toBe(false)
      expect(nightEvents.some((event) => event.kind === 'run.stopped' || event.kind === 'recovery.stuck')).toBe(false)
      expect(night.state.stopped ?? null).toBeNull()

      const noonEvents = await noon.log.events()
      const stopReceipt = noonEvents.find((event) => event.kind === 'control.received' && event.path === stop)
      const recoveryReceipt = noonEvents.find((event) => event.kind === 'control.received' && event.path === recovery)
      expect(noonEvents.find((event) => event.kind === 'run.stopped')?.causedBy).toBe(stopReceipt?.id)
      expect(noonEvents.find((event) => event.kind === 'recovery.stuck')?.causedBy).toBe(recoveryReceipt?.id)
      expect(noon.state.stopped).toMatchObject({ by: { kind: 'human', via: 'cli' } })
      expect(atPath(noonEvents, 'control.foreign', stop) + atPath(noonEvents, 'control.foreign', recovery)).toBe(0)
      expect(noonEvents.some((event) => event.kind === 'fault.raised')).toBe(false)

      expect((await readdir(control)).sort()).toEqual(['001-stop.json', '002-recovery.json', '003-malformed.json'])
    } finally {
      for (const session of sessions.reverse()) await session.close()
      await rm(scratch, { recursive: true, force: true })
    }
  })
}

it('reads no writer draft in the control folder as mail', async () => {
  const { scratch, folder, control, session } = await makeDaemon('draft-run')
  try {
    await writeFile(join(control, '.001-add.json.123-abcd.tmp'), '{"kind":"add"')
    await writeFile(join(control, '001-add.json.writing-123'), '{"kind":"add"')

    await session.readInputs()

    const before = await session.log.events()
    expect(before.some((event) =>
      event.kind === 'control.rejected' || event.kind === 'control.received' || event.kind === 'fault.raised',
    )).toBe(false)

    const add = join(control, '001-add.json')
    await writeFile(add, addDrop('from-draft', folder, 'draft-run'))
    await session.readInputs()

    const events = await session.log.events()
    expect(events.filter((event) => event.kind === 'control.received')).toEqual([
      expect.objectContaining({ path: add }),
    ])
    expect(events.some((event) => event.kind === 'control.rejected' || event.kind === 'fault.raised')).toBe(false)
    expect(queueView(session.state).map((row) => row.task.id)).toEqual(['from-draft'])
  } finally {
    await session.close()
    await rm(scratch, { recursive: true, force: true })
  }
})

it('reads each recovery once, whatever its verdict, across a restart', async () => {
  const run = 'read-once-run'
  const { scratch, control, session: initial, openSession } = await makeDaemon(run)
  let session = initial
  try {
    const recovery = (over: Record<string, unknown>) => JSON.stringify({
      kind: 'recovery', runId: run, promptId: 'prompt-1', answers: 'an answer',
      outcome: { kind: 'stuck', commands: [] }, ...over,
    })
    const files = {
      stuck: join(control, '001-stuck.json'),
      recovered: join(control, '002-recovered.json'),
      missing: join(control, '003-missing-prompt.json'),
      foreign: join(control, '004-foreign.json'),
    }
    await writeFile(files.stuck, recovery({}))
    await writeFile(files.recovered, recovery({ outcome: { kind: 'recovered', commands: [{ kind: 'requeue', tasks: [] }] } }))
    await writeFile(files.missing, JSON.stringify({
      kind: 'recovery', runId: run, answers: 'an answer', outcome: { kind: 'stuck', commands: [] },
    }))
    await writeFile(files.foreign, recovery({ runId: 'another-run' }))

    const tally = (events: readonly DaemonEvent[]) => {
      const receiptPaths = new Map(events.flatMap((event) =>
        event.kind === 'control.received' ? [[event.id, event.path] as const] : []))
      const verdicts = (path: string) => events.filter((event) =>
        ((event.kind === 'control.rejected' || event.kind === 'control.foreign') && event.path === path) ||
        ((event.kind === 'recovery.stuck' || event.kind === 'recovery.accepted') &&
          event.causedBy !== null && receiptPaths.get(event.causedBy) === path),
      ).map((event) => event.kind)
      return Object.fromEntries(Object.entries(files).map(([name, path]) =>
        [name, { verdicts: verdicts(path), received: atPath(events, 'control.received', path) }]))
    }

    for (let i = 0; i < 3; i += 1) await session.readInputs()
    const read = tally(await session.log.events())
    expect(read).toEqual({
      stuck: { verdicts: ['recovery.stuck'], received: 1 },
      recovered: { verdicts: ['recovery.accepted'], received: 1 },
      missing: { verdicts: ['control.rejected'], received: 0 },
      foreign: { verdicts: ['control.foreign'], received: 0 },
    })

    await session.close()
    session = await openSession()
    await session.readInputs()

    expect(tally(await session.log.events())).toEqual(read)
  } finally {
    await session.close()
    await rm(scratch, { recursive: true, force: true })
  }
})

it.each([
  [{ only: ['site'] }, 'site', { project: 'docs' }, 'only list'],
  [{ share: { site: 0 } }, 'docs', { project: 'site' }, '0% row share'],
  [{}, 'docs', { selfWork: true }, '10% row cap'],
] as const)('refuses a control add under lane rules %j', async (rules, project, fields, why) => {
  const { scratch, folder, control, session } = await makeDaemon('restricted-run', {}, {}, {
    ...('only' in rules && rules.only !== undefined ? { only: [...rules.only] } : rules),
  })
  try {
    const origin = { kind: 'human', via: 'cli' }
    const task = { id: 'allowed-row', budget: 1, minutes: 5, lock: null, cwd: folder, brief: 'Do the queued work.', project }
    const edits: object[] = [
      { kind: 'add', task },
      { kind: 'add', task: { ...task, id: 'held-row', ...fields } },
    ]
    if ('project' in fields) edits.push({ kind: 'amend', task: 'allowed-row', patch: fields })
    for (const [index, edit] of edits.entries()) {
      await writeFile(join(control, `${index}.json`), JSON.stringify({ ...edit, origin, runId: 'restricted-run' }))
    }
    const result = await session.readInputs()
    expect(result.refused).toBe(edits.length - 1)
    expect(result.state.queue.map(row => [row.id, row.project])).toEqual([['allowed-row', project]])
    const events = await session.log.events()
    const reasons = events.flatMap(event => event.kind === 'control.rejected' ? [event.detail] : [])
    expect(reasons).toEqual(Array.from({ length: edits.length - 1 }, () => expect.stringContaining(why)))
    expect((await session.readInputs()).refused).toBe(0)
  } finally {
    await session.close()
    await rm(scratch, { recursive: true, force: true })
  }
})

it('admits control adds read together that fit the lane limits only together', async () => {
  const { scratch, folder, control, session } = await makeDaemon('joint-run', {}, {}, { share: { site: 50 }, selfWorkCapPct: 50 })
  try {
    const task = { budget: 1, minutes: 5, lock: null, cwd: folder, brief: 'Do the queued work.' }
    const adds = [
      { ...task, id: 'alpha-row', project: 'site', selfWork: true },
      { ...task, id: 'beta-row', project: 'docs', selfWork: true },
      { ...task, id: 'beta-row', project: 'docs', selfWork: true },
      { ...task, id: 'gamma-row', project: 'site' },
    ]
    for (const [index, added] of adds.entries()) {
      await writeFile(join(control, `${index}.json`), JSON.stringify({ kind: 'add', task: added, origin: { kind: 'human', via: 'cli' }, runId: 'joint-run' }))
    }
    const result = await session.readInputs()
    expect(result.state.queue.map(row => row.id)).toEqual(['beta-row', 'gamma-row'])
    const events = await session.log.events()
    expect(events.flatMap(event => event.kind === 'control.rejected' ? [event.detail] : [])).toEqual([expect.stringContaining('alpha-row: ')])
    // Every file gets one answer that names its own receipt, so a restart rereads none.
    const receipts = events.filter(event => event.kind === 'control.received')
    const answers = events.filter(event => event.kind === 'control.rejected' || event.kind === 'queue.edited')
    expect(answers.map(event => event.causedBy).sort()).toEqual(receipts.map(event => event.id).sort())
    expect(await session.readInputs()).toMatchObject({ applied: 0, refused: 0 })
  } finally {
    await session.close()
    await rm(scratch, { recursive: true, force: true })
  }
})

it('answers waiting control adds before a later command reads the queue', async () => {
  const { scratch, folder, control, session } = await makeDaemon('ordered-run', {}, {}, { selfWorkCapPct: 50 })
  try {
    const origin = { kind: 'human', via: 'cli' }
    const task = { budget: 1, minutes: 5, lock: null, cwd: folder, brief: 'Do the queued work.' }
    const commands = [
      { kind: 'add', task: { ...task, id: 'alpha-row', selfWork: true } },
      { kind: 'add', task: { ...task, id: 'beta-row' } },
      { kind: 'drop', task: 'alpha-row', why: 'Not tonight.' },
    ]
    for (const [index, command] of commands.entries()) {
      await writeFile(join(control, `${index}.json`), JSON.stringify({ ...command, origin, runId: 'ordered-run' }))
    }
    expect((await session.readInputs()).state.queue.map(row => row.id)).toEqual(['beta-row'])
    const edits = (await session.log.events()).flatMap(event => event.kind === 'queue.edited' ? [[event.edit.kind, event.outcome.kind]] : [])
    expect(edits).toEqual([['add', 'applied'], ['add', 'applied'], ['drop', 'applied']])
  } finally {
    await session.close()
    await rm(scratch, { recursive: true, force: true })
  }
})

it('keeps dropped admissions in every control batch regardless of retry order or classification', async () => {
  const failures: object[] = []
  for (const limit of ['project', 'self-work']) {
    const rules = limit === 'project' ? { share: { site: 50 } } : { selfWorkCapPct: 50 }
    const { scratch, folder, control, session } = await makeDaemon('retry-run', {}, {}, rules)
    try {
      const task = { budget: 1, minutes: 5, lock: null, cwd: folder, brief: 'Check the examples.', project: 'docs' }
      const limited = limit === 'project' ? { project: 'site' } : { selfWork: true }
      const add = (id: string, fields: object) => ({ kind: 'add', task: { ...task, id, ...fields } })
      let sequence = 0
      const poll = async (commands: object[]) => {
        for (const command of commands) {
          await writeFile(join(control, String(++sequence).padStart(3, '0') + '.json'), JSON.stringify({
            ...command, origin: { kind: 'human', via: 'cli' }, runId: 'retry-run',
          }))
        }
        return session.readInputs()
      }
      await poll([add('beta-row', {}), add('alpha-row', limited), { kind: 'drop', task: 'alpha-row', why: 'Deferred.' }])
      for (const project of ['site', 'docs']) for (const selfWork of [true, false]) for (const retryFirst of [true, false]) {
        const commands = [add('alpha-row', { project, selfWork }), add('gamma-row', limited)]
        const result = await poll(retryFirst ? commands : commands.reverse())
        const ids = result.state.queue.map(row => row.id)
        if (ids.join() !== 'beta-row' || result.refused !== 2) failures.push({ limit, project, selfWork, retryFirst, ids })
      }
      const reasons = (await session.log.events()).flatMap(event => event.kind === 'control.rejected' ? [event.detail] : [])
      expect.soft(reasons.filter(reason => reason.includes('alpha-row: already admitted'))).toHaveLength(8)
      const impossible = { preconditions: [{ kind: 'file-exists', glob: 'var/liveness/missing.json' }] }
      const blocked = await poll([add('gamma-row', limited), add('delta-row', impossible)])
      expect(blocked.state.queue.map(row => row.id)).toEqual(['beta-row'])
      const allowed = await poll([add('epsilon-row', {}), add('gamma-row', limited)])
      expect(allowed.state.queue.map(row => row.id)).toEqual(['beta-row', 'epsilon-row', 'gamma-row'])
    } finally {
      await session.close()
      await rm(scratch, { recursive: true, force: true })
    }
  }
  expect(failures).toEqual([])
})

it('takes back a dropped row a queue command returns, on its first admission', async () => {
  const { scratch, folder, control, session } = await makeDaemon('return-run', {}, {}, { share: { site: 50 } })
  try {
    const origin = { kind: 'human', via: 'cli' }
    const task = { budget: 1, minutes: 5, lock: null, cwd: folder, brief: 'Do the queued work.' }
    const poll = async (name: string, commands: object[]) => {
      for (const [index, command] of commands.entries()) {
        await writeFile(join(control, `${name}-${index}.json`), JSON.stringify({ ...command, origin, runId: 'return-run' }))
      }
      const result = await session.readInputs()
      return { refused: result.refused, ids: result.state.queue.map(row => row.id) }
    }
    const site = { ...task, id: 'alpha-row', project: 'site' }
    const drop = { kind: 'drop', task: 'alpha-row', why: 'Held.' }
    expect(await poll('a', [{ kind: 'add', task: { ...task, id: 'beta-row', project: 'docs' } }, { kind: 'add', task: site }, drop])).toEqual({ refused: 0, ids: ['beta-row'] })
    expect(await poll('b', [{ kind: 'add', task: { ...site, project: 'docs' }, returning: true }])).toEqual({ refused: 1, ids: ['beta-row'] })
    expect(await poll('c', [{ kind: 'add', task: site, returning: true }])).toEqual({ refused: 0, ids: ['beta-row', 'alpha-row'] })
    // It is still the one site row the share has room for.
    expect(await poll('d', [{ kind: 'add', task: { ...site, id: 'gamma-row' }, returning: true }])).toEqual({ refused: 1, ids: ['beta-row', 'alpha-row'] })
  } finally {
    await session.close()
    await rm(scratch, { recursive: true, force: true })
  }
})
