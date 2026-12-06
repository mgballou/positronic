import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, it } from 'vitest'

import { machineLocks } from '../../../packages/locks/src/index.js'
import { questions, writeConfig } from '../../cli/src/install-config.js'
import { boot } from '../src/main.js'

// A queue edit sent as a control file meets the role-link rule that a queue file's row meets:
// an agent that names a role and no model is refused, whether an add brings it or an amend sets it.
it('refuses a control-file add or amend whose agent names a role and no model', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-control-role-link-'))
  const home = join(scratch, 'home')
  const folder = join(scratch, 'instance')
  const state = join(scratch, 'state')
  const control = join(state, 'positronic', 'nova', 'control')
  await Promise.all([mkdir(home), mkdir(folder), mkdir(control, { recursive: true })])
  const answers = ['nova', folder, 'codex', '', '']
  const config = await questions(async () => answers.shift()!, home)
  config.lanes.push({ name: 'night', at: '23:00', until: '08:00', on: true })
  await writeConfig(config)
  const origin = { kind: 'human', via: 'cli' }
  const row = (id: string, agent?: object) => ({ id, budget: 1, minutes: 5, lock: null, cwd: folder, brief: 'A row.', ...(agent === undefined ? {} : { agent }) })
  let run: Awaited<ReturnType<typeof boot>> | undefined
  try {
    run = await boot(['--config', folder, '--lane', 'night', '--run', 'role-run'], { HOME: home, XDG_STATE_HOME: state }, {
      instanceClaim: 'shared' as const,
      locks: machineLocks({ instance: config.name, root: join(state, 'positronic', 'machine', 'locks') }),
    })
    await writeFile(join(control, '001-add-role-only.json'), JSON.stringify({ kind: 'add', runId: 'role-run', task: row('role-only-row', { kind: 'claude', role: 'reviewer' }), origin }))
    await writeFile(join(control, '002-add-plain.json'), JSON.stringify({ kind: 'add', runId: 'role-run', task: row('plain-row'), origin }))
    await run.readInputs()
    await writeFile(join(control, '003-amend-role-only.json'), JSON.stringify({ kind: 'amend', runId: 'role-run', task: 'plain-row', patch: { agent: { kind: 'claude', role: 'reviewer' } }, origin }))
    await run.readInputs()

    expect(run.state.queue.map((task) => String(task.id))).toEqual(['plain-row'])
    expect(run.state.queue[0]).not.toHaveProperty('agent')
    const refused = (await run.log.events()).flatMap((event) =>
      event.kind === 'queue.edited' && event.outcome.kind === 'rejected' ? [[event.edit.kind, event.outcome.why]] : [])
    expect(refused).toEqual([['add', 'role-without-model'], ['amend', 'role-without-model']])
  } finally {
    await run?.close()
    await rm(scratch, { recursive: true, force: true })
  }
})
