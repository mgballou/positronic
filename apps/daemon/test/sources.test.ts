import { mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, it } from 'vitest'

import { machineLocks } from '../../../packages/locks/src/index.js'
import { preconditionMet } from '../../../packages/deciding/src/commitment.js'
import { absPath, dollars, duration, sourceId, taskId } from '../../../packages/deciding/src/primitives.js'
import type { IntegrationAdapter } from '../../../packages/deciding/src/integration-adapter.js'
import { questions, writeConfig } from '../../cli/src/install-config.js'
import { boot } from '../src/main.js'
import type { DaemonSession } from '../src/main.js'
import { runSession } from '../src/run-loop.js'
import { trustCodexCwds } from './support/codex-trust.js'

async function opensGateOnTick(gate: 'file-exists' | 'signal'): Promise<void> {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-source-watch-'))
  const home = join(scratch, 'home')
  const folder = join(scratch, 'instance')
  const state = join(scratch, 'state')
  await mkdir(home)
  await mkdir(folder)
  const answers = ['nova', folder, 'codex', '', '']
  const config = await questions(async () => answers.shift()!, home)
  config.lanes.push({ name: 'night', at: '00:00', on: true })
  const sources = gate === 'signal' ? [{ kind: 'path' as const, id: 'disk', glob: 'var/liveness/*' }] : []
  await writeConfig(sources.length ? { ...config, sources } : config)
  await trustCodexCwds(config.roots.codex, folder)
  const adapter: IntegrationAdapter = {
    async start(request) { return { runner: `fake:${request.name ?? ''}` } },
    readiness: () => ({ kind: 'ready' }),
    usage: () => null,
  }
  const session = await boot(
    ['--config', folder, '--lane', 'night', '--run', 'source-watch-run'],
    { HOME: home, XDG_STATE_HOME: state },
    {
      locks: machineLocks({ instance: config.name, root: join(state, 'positronic', 'machine', 'locks') }),
      sendPrompt: async () => undefined,
      taskAdapters: { claude: adapter, codex: adapter },
      hasTaskPane: async () => false,
      observePane: async () => ({ kind: 'open', screen: 'working on the task' }),
      probeHarness: async () => { throw new Error('no Herdr in this test') },
    },
  )

  const claim = (await session.log.events()).find((event) => event.kind === 'run.claimed')
  await session.log.append({
    kind: 'queue.loaded', at: session.now, origin: { kind: 'schedule' }, causedBy: claim?.id ?? null,
    tasks: [{
      id: taskId('wait-for-marker'), budget: dollars(5), minutes: duration(20 * 60_000), lock: null,
      cwd: absPath(folder), brief: 'Start when the marker exists.',
      preconditions: [gate === 'signal'
        ? { kind: 'signal', source: sourceId('disk'), match: { kind: 'event-kind', is: 'file-appeared' } }
        : { kind: 'file-exists', glob: 'var/liveness/disk' }],
    }],
  })
  const abort = new AbortController()
  let ticks = 0
  const counted: DaemonSession = Object.create(session, {
    nextDecision: { value: async () => { ticks += 1; return session.nextDecision() } },
  }) as DaemonSession
  const daemonEnd = runSession(counted, { signal: abort.signal })

  async function until(ready: () => Promise<boolean>, description: string): Promise<void> {
    const deadline = Date.now() + 15_000
    while (!await ready()) {
      if (Date.now() >= deadline) throw new Error(`timed out waiting for ${description}`)
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  }

  try {
    await until(async () => (await session.log.events()).some((event) =>
      event.kind === 'run.no_room' && event.task === 'wait-for-marker' && event.why === 'precondition-unmet'), 'the marker gate to hold')
    const marker = join(folder, 'var', 'liveness', 'disk')
    await mkdir(join(folder, 'var', 'liveness'), { recursive: true })
    await writeFile(marker, '')
    await until(async () => session.state.started.includes(taskId('wait-for-marker')), 'the queued row to start')
    const startedAtTick = ticks
    await until(async () => Promise.resolve(ticks > startedAtTick), 'the next source read')
    const emitted = (await session.log.events()).filter((event) => event.kind === 'source.emitted')
    expect(emitted).toHaveLength(1)
    expect(emitted[0]).toMatchObject({ event: { kind: 'file-appeared', payload: { path: marker } } })
    expect(preconditionMet({ kind: 'file-exists', glob: 'var/liveness/disk' }, session.state.world, session.now)).toBe(true)
    await unlink(marker)
    await until(async () => (await session.log.events()).some((event) =>
      event.kind === 'source.emitted' && event.event.kind === 'file-removed'), 'the removed marker event')
    expect((await session.log.events()).filter((event) => event.kind === 'source.emitted')).toHaveLength(2)
  } finally {
    abort.abort()
    await daemonEnd
    await rm(scratch, { recursive: true, force: true })
  }
}

it('opens a file-exists gate on the daemon tick after its marker appears', () => opensGateOnTick('file-exists'))

it('opens a signal gate on a configured path source after its file appears', () => opensGateOnTick('signal'))
