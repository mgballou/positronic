import { appendFile, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'

import { absPath, dollars, instant, mins, paneId, ruleId, taskId } from '../../../packages/deciding/src/index.js'
import { machineLocks } from '../../../packages/locks/src/index.js'
import { questions, writeConfig } from '../../cli/src/install-config.js'
import { writeScheduleStop } from '../../cli/src/control.js'
import { boot } from '../src/main.js'
import { runSession } from '../src/run-loop.js'

it.each([
  {
    fault: 'its log cannot be opened',
    breakSibling: async (run: string) => { await mkdir(join(run, 'log.jsonl'), { recursive: true }) },
  },
  {
    // ENOTDIR on anything below it. Unlike a mode-000 folder, this also refuses root.
    fault: 'its run folder is a plain file',
    breakSibling: async (run: string) => { await writeFile(run, '') },
  },
])('ends the process on stop with a foreign control for a sibling when $fault', async ({ breakSibling }) => {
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
    await breakSibling(join(state, 'positronic', 'nova', 'runs', 'unreadable-sibling'))
    await mkdir(join(state, 'positronic', 'nova', 'control'), { recursive: true })
    const foreignControl = join(state, 'positronic', 'nova', 'control', '000-foreign.json')
    await writeFile(foreignControl, JSON.stringify({
      kind: 'control', verb: 'stop', runId: 'unreadable-sibling', origin: { kind: 'human', via: 'cli' },
    }))
    await writeScheduleStop(config.name, String(session.run), env, now)

    const answerRecap = async (): Promise<void> => {
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const events = await session.log.events()
        if (events.some((event) => event.kind === 'prompt.sent' && event.prompt === 'build-recap')) {
          await writeFile(join(state, 'positronic', 'nova', 'control', '001-receipt.json'), JSON.stringify({
            kind: 'receipt', runId: String(session.run), recap: session.state.title, receipt: { kind: 'local-only' },
          }))
          return
        }
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
    }
    const run = runSession({
      ...session,
      mergeCycle: async () => ({ skipped: 'not-due' as const }),
      haltMerging: () => {},
    }, { exitWhenEnded: true })
    const [, result] = await Promise.all([answerRecap(), run])

    const events = await session.log.events()
    expect(result).toBe('ended')
    const recapIndex = events.findIndex((event) => event.kind === 'recap.published')
    const endedIndex = events.findIndex((event) => event.kind === 'run.ended')
    expect(recapIndex).toBeGreaterThan(-1)
    expect(endedIndex).toBeGreaterThan(recapIndex)
    expect(events.filter((event) => event.kind === 'run.stopped')).toHaveLength(1)
    expect(await readdir(join(state, 'positronic', 'nova', 'control'))).toContain('000-foreign.json')
    expect(events.some((event) => event.kind === 'control.foreign' && event.path === foreignControl)).toBe(true)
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
