/** An agent that is done but cannot say so answers every ask. The daemon must stop asking and tell the run owner. */

import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, it } from 'vitest'

import type { IntegrationAdapter } from '../../../packages/deciding/src/integration-adapter.js'
import { QUEUE_FILE_SOURCE, absPath, dollars, mins, taskId } from '../../../packages/deciding/src/index.js'
import { machineLocks } from '../../../packages/locks/src/index.js'
import { questions, writeConfig } from '../../cli/src/install-config.js'
import { boot } from '../src/main.js'
import { trustCodexCwds } from './support/codex-trust.js'

it('asks an idle agent twice in 26 minutes, then logs one notice to the run owner', async ({ onTestFinished }) => {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-status-asks-'))
  onTestFinished(() => rm(scratch, { recursive: true, force: true }))
  const home = join(scratch, 'home'), folder = join(scratch, 'instance'), state = join(scratch, 'state')
  await Promise.all([mkdir(home), mkdir(folder)])
  const answers = ['nova', folder, 'codex', '', '']
  const config = await questions(async () => answers.shift()!, home)
  config.lanes.push({ name: 'night', at: '23:00', until: '08:00', on: true })
  config.pools = { codex: { concurrency: 1 } }
  await writeConfig(config)
  await trustCodexCwds(config.roots.codex, folder)

  let now = 1_800_000_000_000
  // The last screen stays; the one before it is read once.
  let screens = ['Finished the work.']
  const sent: { readonly to: string; readonly body: string }[] = []
  const adapter: IntegrationAdapter = {
    start: async (request) => ({ runner: `fake:${request.name ?? ''}` }), readiness: () => ({ kind: 'ready' }), usage: () => null,
  }
  const session = await boot(['--config', folder, '--lane', 'night', '--run', 'idle-run'], { HOME: home, XDG_STATE_HOME: state }, {
    locks: machineLocks({ instance: 'nova', root: join(state, 'positronic', 'machine', 'locks') }),
    now: () => now, taskAdapters: { codex: adapter }, hasTaskPane: async () => true,
    // One read finds the prompt just put, the next finds the answer.
    sendPrompt: async (to, body) => {
      sent.push({ to, body })
      if (to === 'idle-row') screens = ['', `\n\n• The sentinel path is read-only (${sent.length}).`].map((reply) => `› ${body}${reply}\n\n› Ask for anything`)
    },
    observePane: async () => ({ kind: 'open', screen: (screens.length > 1 ? screens.shift() : screens[0]) ?? '', working: false }),
    probeHarness: async () => { throw new Error('no Herdr in this test') },
  })
  try {
    await session.log.append({
      kind: 'queue.edited', at: session.now,
      edit: { kind: 'add', task: {
        id: taskId('idle-row'), budget: dollars(1), minutes: mins(60), lock: null, cwd: absPath(folder), brief: 'Do the row.', agent: { kind: 'codex', pool: 'codex' },
      }, origin: { kind: 'human', via: 'cli' } },
      outcome: { kind: 'applied' }, origin: { kind: 'source', source: QUEUE_FILE_SOURCE }, causedBy: null,
    })
    expect(await session.dispatch(await session.nextDecision())).toBe('dispatched')
    for (const end = now + 26 * 60_000; now < end; now += 3_000) await session.observeTasks()

    const events = await session.log.events()
    expect(events.map(({ kind }) => kind).filter((kind) => /^task\.(status_asked|approach_asked|stuck)$/.test(kind)))
      .toEqual(['task.status_asked', 'task.approach_asked', 'task.stuck'])
    expect(events.flatMap((event) => event.kind === 'prompt.sent' ? [[event.prompt, String(event.to)]] : [])).toEqual([
      ['task-brief', 'idle-row'], ['status-check', 'idle-row'], ['approach-change', 'idle-row'], ['agent-blocked', 'nova-runner'],
    ])
    expect(sent.filter(({ to }) => to === 'nova-runner')).toEqual([
      { to: 'nova-runner', body: expect.stringContaining('The sentinel path is read-only (3).') },
    ])
  } finally {
    await session.close()
  }
}, 60_000)
