import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, it } from 'vitest'

import { machineLocks } from '../../../packages/locks/src/index.js'
import { questions, writeConfig } from '../../cli/src/install-config.js'
import { boot } from '../src/main.js'

it('applies a named queue edit only in its run when two runs share one control folder', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-shared-control-'))
  const home = join(scratch, 'home')
  const folder = join(scratch, 'instance')
  const state = join(scratch, 'state')
  const control = join(state, 'positronic', 'nova', 'control')
  const lockRoot = join(state, 'positronic', 'machine', 'locks')
  await Promise.all([mkdir(home), mkdir(folder), mkdir(control, { recursive: true })])
  const answers = ['nova', folder, 'codex', '', '']
  const config = await questions(async () => answers.shift()!, home)
  config.lanes.push(
    { name: 'night', at: '23:00', until: '08:00', on: true },
    { name: 'day', at: '08:00', until: '23:00', on: true },
  )
  await writeConfig(config)
  const env = { HOME: home, XDG_STATE_HOME: state }
  const dependencies = (instance: string) => ({
    instanceClaim: 'shared' as const,
    locks: machineLocks({ instance, root: lockRoot }),
  })
  let namedRun: Awaited<ReturnType<typeof boot>> | undefined
  let otherRun: Awaited<ReturnType<typeof boot>> | undefined
  try {
    namedRun = await boot(['--config', folder, '--lane', 'night', '--run', 'named-run'], env, dependencies(config.name))
    otherRun = await boot(['--config', folder, '--lane', 'day', '--run', 'other-run'], env, dependencies(config.name))
    await writeFile(join(control, '001-queue-edit.json'), JSON.stringify({
      kind: 'add',
      runId: 'named-run',
      task: { id: 'target-task', budget: 1, minutes: 5, lock: null, cwd: folder, brief: 'Only the named run applies this edit.' },
      origin: { kind: 'human', via: 'cli' },
    }))

    await otherRun.readInputs()
    await namedRun.readInputs()

    expect(otherRun.state.queue.map((task) => task.id)).toEqual([])
    expect((await otherRun.log.events()).some((event) => event.kind === 'control.foreign')).toBe(true)
    expect(namedRun.state.queue.map((task) => task.id)).toEqual(['target-task'])
    expect((await namedRun.log.events()).some((event) => event.kind === 'control.foreign')).toBe(false)
  } finally {
    await otherRun?.close()
    await namedRun?.close()
    await rm(scratch, { recursive: true, force: true })
  }
})
