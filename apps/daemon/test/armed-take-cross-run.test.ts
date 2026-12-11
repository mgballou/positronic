/**
 * **An arming is taken once, whichever run comes back.**
 *
 * The crash is real: a file where `armed/archive` should be makes the archive
 * step throw after the claim has logged `week.override_set`, so the boot dies
 * exactly between the two. The next boot is a later run with its own log.
 */

import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'

import { machineLocks } from '../../../packages/locks/src/index.js'
import { run as control } from '../../cli/src/control.js'
import { questions, writeConfig } from '../../cli/src/install-config.js'
import { boot } from '../src/main.js'

let scratch = '', home = '', folder = '', state = ''

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'positronic-armed-cross-run-'))
  home = join(scratch, 'home')
  folder = join(scratch, 'instance')
  state = join(scratch, 'state')
  await Promise.all([mkdir(home), mkdir(folder)])
  const answers = ['nova', folder, 'codex', '', '']
  const config = await questions(async () => answers.shift()!, home)
  config.lanes.push({ name: 'night', at: '23:00', until: '08:00', on: true })
  config.lanes.push({ name: 'noon', at: '12:00', until: '14:00', on: true })
  await writeConfig(config)
})
afterEach(async () => {
  await rm(scratch, { recursive: true, force: true })
})

const env = () => ({ HOME: home, XDG_STATE_HOME: state, POSITRONIC_INSTANCE: 'nova' })
const armed = (): string => join(state, 'positronic', 'nova', 'armed')
const AFTERNOON = new Date(2026, 10, 16, 15, 0).getTime()
const EVENING = new Date(2026, 10, 16, 23, 5).getTime()
const NEXT_EVENING = new Date(2026, 10, 17, 23, 5).getTime()

const arm = async (at: number, ...args: string[]): Promise<void> => {
  const result = await control(['override-week', ...args], env(), () => at, async () => null)
  expect(result.code, result.stderr).toBe(0)
}

const bootAt = async (at: number, lane = 'night') => {
  const locks = machineLocks({
    instance: 'nova', root: join(state, 'positronic', 'machine', 'locks'),
    probe: { alive: () => false, startedAt: () => null },
  })
  const session = await boot(['--config', folder, '--lane', lane], env(), { locks, now: () => at })
  if ('kind' in session) throw new Error('boot unexpectedly returned already')
  return session
}

/** Boot a run that logs what it takes and dies before it can archive. */
const crashBeforeArchive = async (at: number): Promise<void> => {
  const blocker = join(armed(), 'archive')
  await writeFile(blocker, 'not a folder')
  await expect(bootAt(at)).rejects.toThrow(/ENOTDIR|EEXIST/)
  await rm(blocker)
}

const overrideLines = async (at: number, lane = 'night') => {
  const session = await bootAt(at, lane)
  try {
    const kinds = (await session.log.events()).map((event) => event.kind).filter((kind) => kind.startsWith('week.override'))
    return { run: session.run, on: session.state.weekOverride, kinds }
  } finally {
    await session.close()
  }
}

it("does not give a crashed run's next-run arming to the run after it", async () => {
  await arm(AFTERNOON, '--lane', 'night')
  await crashBeforeArchive(EVENING)

  expect(await overrideLines(NEXT_EVENING)).toEqual({ run: '2026-11-17-night', on: false, kinds: [] })
  expect(await readdir(armed())).toEqual(['archive'])
  expect(await readdir(join(armed(), 'archive', '2026-11-16-night'))).toEqual(['override-week-night-next.json'])
})

it('does not call a dated arming expired when the run of its night took it', async () => {
  await arm(AFTERNOON, '--lane', 'night', '--for', '2026-11-16')
  await crashBeforeArchive(EVENING)

  expect(await overrideLines(NEXT_EVENING)).toEqual({ run: '2026-11-17-night', on: false, kinds: [] })
  expect(await readdir(armed())).toEqual(['archive'])
})

it('takes a lane armed again after the crash', async () => {
  await arm(AFTERNOON, '--lane', 'night')
  await crashBeforeArchive(EVENING)
  await arm(EVENING + 60_000, '--lane', 'night')

  expect(await overrideLines(NEXT_EVENING)).toEqual({ run: '2026-11-17-night', on: true, kinds: ['week.override_set'] })
})

it("does not mistake another lane's take for its own", async () => {
  await arm(AFTERNOON, '--lane', 'night')
  await arm(AFTERNOON, '--lane', 'noon')
  expect((await overrideLines(new Date(2026, 10, 16, 12, 5).getTime(), 'noon')).on).toBe(true)

  expect((await overrideLines(EVENING)).on).toBe(true)
})
