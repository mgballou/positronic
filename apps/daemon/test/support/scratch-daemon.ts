import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { machineLocks } from '../../../../packages/locks/src/index.js'
import { questions, writeConfig } from '../../../cli/src/install-config.js'
import { boot } from '../../src/main.js'
import type { DaemonSession } from '../../src/main.js'

/**
 * A daemon booted through `boot` on a scratch HOME and state folder, with a clock the test
 * moves and no herdr, harness or GitHub. `add` queues a row the way `positronic queue add`
 * does, through a control file; `sent` keeps every prompt the daemon would have typed.
 */
export type ScratchDaemon = {
  readonly scratch: string
  /** The instance folder: a row's `cwd` that exists. */
  readonly folder: string
  readonly session: DaemonSession
  readonly sent: string[]
  readonly clock: () => number
  readonly advance: (ms: number) => void
  readonly add: (task: Readonly<Record<string, unknown>> & { readonly id: string }) => Promise<void>
  readonly close: () => Promise<void>
}

export async function scratchDaemon(run: string): Promise<ScratchDaemon> {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-scratch-daemon-'))
  const home = join(scratch, 'home'), folder = join(scratch, 'instance'), state = join(scratch, 'state')
  const control = join(state, 'positronic', 'nova', 'control')
  await Promise.all([home, folder, control].map((path) => mkdir(path, { recursive: true })))
  const answers = ['nova', folder, 'claude', '', '']
  const config = await questions(async () => answers.shift()!, home)
  config.lanes.push({ name: 'night', at: '23:00', until: '08:00', on: true })
  config.seeds.ceiling = 85
  await writeConfig(config)

  // 23:30 local, inside the lane's window, so the test does not depend on when it runs.
  let now = new Date(2026, 0, 14, 23, 30).getTime()
  const sent: string[] = []
  const session = await boot(
    ['--config', folder, '--lane', 'night', '--run', run],
    { HOME: home, XDG_STATE_HOME: state },
    {
      locks: machineLocks({ instance: config.name, root: join(state, 'positronic', 'machine', 'locks') }),
      now: () => now,
      herdrRun: () => { throw new Error('no herdr in this test') },
      launchHarness: async () => { throw new Error('no row should start in this test') },
      probeHarness: async () => undefined,
      sendPrompt: async (_name, prompt) => { sent.push(prompt) },
      pullRequests: async () => [],
    },
  )
  if ('reason' in session) throw new Error(`the run was already ${session.reason}`)

  let added = 0
  return {
    scratch, folder, session, sent,
    clock: () => now,
    advance: (ms) => { now += ms },
    add: async (task) => {
      added += 1
      await writeFile(join(control, `${String(added).padStart(3, '0')}-add.json`),
        JSON.stringify({ kind: 'add', runId: run, origin: { kind: 'human', via: 'cli' }, task }))
    },
    close: async () => {
      await session.close()
      await rm(scratch, { recursive: true, force: true })
    },
  }
}
