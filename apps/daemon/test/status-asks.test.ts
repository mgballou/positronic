/** An agent that is done but cannot say so answers every status check. The daemon must stop asking and tell the run owner. */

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

const TICK = 13_000

it('asks an idle agent three times in 26 minutes, then logs one notice to the run owner', async ({ onTestFinished }) => {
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
  // The last screen stays; the ones before it are each read once.
  let screens = ['Finished the work.']
  const sent: { readonly to: string; readonly body: string }[] = []
  const adapter: IntegrationAdapter = {
    start: async (request) => ({ runner: `fake:${request.name ?? ''}` }), readiness: () => ({ kind: 'ready' }), usage: () => null,
  }
  const session = await boot(['--config', folder, '--lane', 'night', '--run', 'idle-run'], { HOME: home, XDG_STATE_HOME: state }, {
    locks: machineLocks({ instance: 'nova', root: join(state, 'positronic', 'machine', 'locks') }),
    now: () => now, taskAdapters: { codex: adapter }, hasTaskPane: async () => true,
    // One read finds the prompt just put, the next finds the answer. The agent never uses the tag.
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
    for (const end = now + 26 * 60_000; now < end; now += TICK) await session.observeTasks()

    const events = await session.log.events()
    expect(events.filter((event) => event.kind === 'task.status_asked')).toHaveLength(3)
    const [stuck, ...more] = events.filter((event) => event.kind === 'task.stuck')
    expect(more).toEqual([])
    const reply = stuck?.lastStatus ?? ''
    expect(reply).toContain('The sentinel path is read-only')
    const owner = events.filter((event) => event.kind === 'prompt.sent' && event.prompt === 'agent-blocked')
    expect(owner).toEqual([expect.objectContaining({ to: 'nova-runner', slots: { agent: 'idle-row', dialog: reply } })])
    expect(events.filter((event) => event.kind === 'prompt.putting' && event.prompt === 'agent-blocked')).toHaveLength(1)
    expect(sent.filter(({ to }) => to === 'nova-runner')).toEqual([{ to: 'nova-runner', body: expect.stringContaining(reply) }])
  } finally {
    await session.close()
  }
}, 60_000)
