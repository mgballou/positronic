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
  restart(): Promise<void>
  readonly sent: string[]
  readonly clock: () => number
  readonly advance: (ms: number) => void
  readonly add: (task: Readonly<Record<string, unknown>> & { readonly id: string }) => Promise<void>
  /** Takes a row out of the queue, as `positronic queue drop` does. */
  readonly drop: (task: string) => Promise<void>
  readonly close: () => Promise<void>
}

export async function scratchDaemon(run: string, sources?: Parameters<typeof writeConfig>[0]['sources']): Promise<ScratchDaemon> {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-scratch-daemon-'))
  const home = join(scratch, 'home'), folder = join(scratch, 'instance'), state = join(scratch, 'state')
  const control = join(state, 'positronic', 'nova', 'control')
  await Promise.all([home, folder, control].map((path) => mkdir(path, { recursive: true })))
  const answers = ['nova', folder, 'claude', '', '']
  const config = await questions(async () => answers.shift()!, home)
  config.lanes.push({ name: 'night', at: '23:00', until: '08:00', on: true })
  config.seeds.ceiling = 85
  await writeConfig(sources === undefined ? config : { ...config, sources })

  // 23:30 local, inside the lane's window, so the test does not depend on when it runs.
  let now = new Date(2026, 0, 14, 23, 30).getTime()
  const sent: string[] = []
  const start = () => boot(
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
  let session = await start()
  if ('reason' in session) throw new Error(`the run was already ${session.reason}`)

  let edits = 0
  const edit = async (kind: 'add' | 'drop', body: Readonly<Record<string, unknown>>): Promise<void> => {
    edits += 1
    await writeFile(join(control, `${String(edits).padStart(3, '0')}-${kind}.json`),
      JSON.stringify({ kind, runId: run, origin: { kind: 'human', via: 'cli' }, ...body }))
  }
  return {
    scratch, folder, sent,
    get session() { return session },
    async restart() { await session.close(); session = await start() },
    clock: () => now,
    advance: (ms) => { now += ms },
    add: (task) => edit('add', { task }),
    drop: (task) => edit('drop', { task, why: 'no longer wanted' }),
    close: async () => {
      await session.close()
      await rm(scratch, { recursive: true, force: true })
    },
  }
}
