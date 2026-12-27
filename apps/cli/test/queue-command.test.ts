import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const box = { root: '' }
beforeEach(async () => {
  box.root = await mkdtemp(join(tmpdir(), 'positronic-queue-check-'))
})
afterEach(async () => {
  await rm(box.root, { recursive: true, force: true })
})

const bin = fileURLToPath(new URL('../src/bin.ts', import.meta.url))
const tsx = fileURLToPath(new URL('../../../node_modules/.bin/tsx', import.meta.url))
const queuePath = (): string => join(box.root, 'queue.json')
const lanesPath = (): string => join(box.root, 'lanes.json')
const lane = {
  name: 'night',
  on: true,
  familyCaps: { sol: 1 },
  modelFamilies: [{ family: 'sol', models: [{ id: 'gpt-6.1-sol' }] }],
}
const row = (id: string) => ({
  id,
  cwd: `/repos/${id}`,
  budget: 1,
  minutes: 15,
  lock: null,
  lane: 'night',
  brief: `briefs/${id}.md`,
  agent: { model: 'gpt-6.1-sol' },
})

const invoke = () => spawnSync(tsx, [
  bin,
  'queue',
  'check',
  queuePath(),
  '--lanes',
  lanesPath(),
], { encoding: 'utf8', timeout: 30_000 })

const invokeRowCheck = () => spawnSync(tsx, [bin, 'queue', 'check', queuePath()], { encoding: 'utf8', timeout: 30_000 })

const invokeDepthCheck = (windowMinutes: number) => spawnSync(tsx, [
  bin,
  'queue',
  'check',
  queuePath(),
  '--lanes',
  lanesPath(),
  '--window-minutes',
  String(windowMinutes),
], { encoding: 'utf8', timeout: 30_000 })

describe('positronic queue check', () => {
  it('prints violations and exits 1 when the queue exceeds a family cap', async () => {
    await writeFile(queuePath(), JSON.stringify({ rows: [row('row-a'), row('row-b')] }))
    await writeFile(lanesPath(), JSON.stringify([lane]))

    const result = invoke()
    expect(result.status).toBe(1)
    expect(result.stderr).toBe('')
    expect(result.stdout).toBe('night: model family sol may run at least 2 rows at once; cap is 1\n')
  })

  it('prints success and exits 0 for a valid queue', async () => {
    await writeFile(queuePath(), JSON.stringify({ rows: [row('row-a')] }))
    await writeFile(lanesPath(), JSON.stringify([lane]))

    const result = invoke()
    expect(result.status).toBe(0)
    expect(result.stderr).toBe('')
    expect(result.stdout).toBe('Queue is valid.\n')
  })

  it('accepts task rows using the one-file load check', async () => {
    await writeFile(queuePath(), JSON.stringify({ rows: [{ ...row('row-a'), cwd: '/repos/row-a/' }] }))

    const result = invokeRowCheck()
    expect(result.status).toBe(0)
    expect(result.stdout).toBe('Queue is valid.\n')
    expect(result.stderr).toBe('')
  })

  it('reports an invalid task id as a queue.rowRefused and exits 1', async () => {
    await writeFile(queuePath(), JSON.stringify({ rows: [row('A bad task id')] }))

    const result = invokeRowCheck()
    expect(result.status).toBe(1)
    expect(result.stdout).toBe('queue.rowRefused A bad task id: "A bad task id" is not [a-z][a-z0-9_-]{0,31}\n')
    expect(result.stderr).toBe('')
  })

  it('reports the same foreign lock as the daemon for a directory queue file', async () => {
    const folder = join(box.root, 'instance')
    const laneDir = join(folder, 'queue', 'night')
    await mkdir(laneDir, { recursive: true })
    const task = { name: 'desk-row', brief: 'Check the lock', budget_minutes: 10, cwd: folder, lock: 'other-repo' }
    const path = join(laneDir, 'tasks.json')
    await writeFile(path, JSON.stringify([task, { ...task, name: 'worktree', cwd: join(folder, 'worktree') }]))
    const result = spawnSync(process.execPath, ['--import', 'tsx', bin, 'queue', 'check', path], { encoding: 'utf8', timeout: 30_000 })
    expect(result.status).toBe(1)
    expect(result.stdout).toBe('queue.rowRefused desk-row: queue/night/tasks.json#1: foreignTarget: cwd resolves to instance but lock names other-repo\n')
  })

  it('reserves names in the destination lane before loading pending rows', async () => {
    const folder = join(box.root, 'queue')
    await mkdir(join(folder, 'night'), { recursive: true })
    await mkdir(join(folder, 'pending'))
    const task = { name: 'already', brief: 'Check', budget_minutes: 10, cwd: box.root }
    await writeFile(join(folder, 'night', 'tasks.json'), JSON.stringify([task]))
    const path = join(folder, 'pending', 'one.json')
    await writeFile(path, JSON.stringify({ rows: [], tasks: [{ ...task, lane: 'day' }, { ...task, lane: 'night' }] }))
    const result = spawnSync(process.execPath, ['--import', 'tsx', bin, 'queue', 'check', path], { encoding: 'utf8', timeout: 30_000 })
    expect(result.status).toBe(1)
    expect(result.stdout).toBe('queue.rowRefused already: queue/pending/one.json#2: already is already queued at queue/night/tasks.json#1\n')
  })

  it('checks the lock even when checking lane capacity without a depth target', async () => {
    await writeFile(queuePath(), JSON.stringify({ rows: [{ ...row('row-a'), lock: 'other-repo' }] }))
    await writeFile(lanesPath(), JSON.stringify([lane]))
    const result = invoke()
    expect(result.status).toBe(1)
    expect(result.stdout).toContain('foreignTarget: cwd resolves to row-a but lock names other-repo')
  })

  it('refuses a task whose cwd names a different target repo', async () => {
    await writeFile(queuePath(), JSON.stringify({ rows: [{ ...row('row-a'), cwd: '/repos/positronic/', project: 'another-repo' }] }))

    const result = invokeRowCheck()
    expect(result.status).toBe(1)
    expect(result.stdout).toContain('queue.rowRefused row-a: foreignTarget: cwd resolves to positronic but project names another-repo\n')
  })

  it('refuses a task whose agent link names a role and no model, as the daemon does', async () => {
    // the check and the daemon share queueRowLoadWhy, so a row the daemon refuses is not called valid here.
    await writeFile(queuePath(), JSON.stringify({ rows: [
      { ...row('role-only'), cwd: '/repos/role-only/', agent: { kind: 'claude', role: 'reviewer' } },
      { ...row('role-model'), cwd: '/repos/role-model/', agent: { kind: 'claude', role: 'reviewer', model: 'claude-sonnet-5-5' } },
    ] }))

    const result = invokeRowCheck()
    expect(result.status).toBe(1)
    expect(result.stderr).toBe('')
    expect(result.stdout).toBe('queue.rowRefused role-only: agent.role "reviewer" names no model, and nothing resolves a role to a model at start\n')
  })
})

describe('positronic queue depth check', () => {
  it('fails when a shared exclusive lock leaves the queue short of twice its window', async () => {
    await writeFile(queuePath(), JSON.stringify({ rows: [
      { ...row('row-a'), minutes: 30, lock: 'shared-resource', cwd: '/repos/shared-resource/' },
      { ...row('row-b'), minutes: 30, lock: 'shared-resource', cwd: '/repos/shared-resource/' },
    ] }))
    await writeFile(lanesPath(), JSON.stringify([{
      ...lane,
      familyCaps: { sol: 2 },
      modelFamilies: [{ family: 'sol', models: [{ id: 'gpt-6.1-sol' }] }],
    }]))

    const result = invokeDepthCheck(60)
    expect(result.status).toBe(1)
    expect(result.stderr).toBe('')
    expect(result.stdout).toContain('night/sol: queue has 60 planned minutes; needs 120 for 2x of 60 minutes (60 minutes short)\n')
  })

  it('uses a 1x target for Claude and passes when the planned minutes meet it', async () => {
    await writeFile(queuePath(), JSON.stringify({ rows: [{
      ...row('row-a'), minutes: 60, lock: null, cwd: '/repos/row-a/', agent: { model: 'claude-sonnet-4' },
    }] }))
    await writeFile(lanesPath(), JSON.stringify([{
      name: 'night',
      on: true,
      familyCaps: { claude: 1 },
      modelFamilies: [{ family: 'claude', models: [{ id: 'claude-sonnet-4' }] }],
    }]))

    const result = invokeDepthCheck(60)
    expect(result.status).toBe(0)
    expect(result.stderr).toBe('')
    expect(result.stdout).toBe('night/claude: queue has 60 planned minutes; target 60 for 1x of 60 minutes\n')
  })

  it('passes at exactly twice the window for a non-Claude family', async () => {
    const ids = ['a', 'b', 'c', 'd']
    await writeFile(queuePath(), JSON.stringify({ rows: ids.map((id, index) => ({
      ...row(`row-${id}`),
      minutes: 60,
      lock: null,
      cwd: `/repos/row-${id}/`,
      ...(index === 0 ? {} : { preconditions: [{ kind: 'after', tasks: [`row-${ids[index - 1]}`] }] }),
    })) }))
    await writeFile(lanesPath(), JSON.stringify([{
      ...lane,
      familyCaps: { sol: 2 },
      modelFamilies: [{ family: 'sol', models: [{ id: 'gpt-6.1-sol' }] }],
    }]))

    const result = invokeDepthCheck(60)
    expect(result.status).toBe(0)
    expect(result.stderr).toBe('')
    expect(result.stdout).toBe('night/sol: queue has 240 planned minutes; target 240 for 2x of 60 minutes\n')
  })

  it('skips families with no available slots', async () => {
    await writeFile(queuePath(), JSON.stringify({ rows: [] }))
    await writeFile(lanesPath(), JSON.stringify([{
      ...lane,
      familyCaps: { sol: 0 },
      modelFamilies: [{ family: 'sol', models: [{ id: 'gpt-6.1-sol' }] }],
    }]))

    const result = invokeDepthCheck(60)
    expect(result.status).toBe(0)
    expect(result.stdout).toBe('queue depth: no lane family has available slots\n')
    expect(result.stderr).toBe('')
  })
})

describe('queue depth review regressions', () => {
  it('uses the Claude target when the model family has a product family name', async () => {
    await writeFile(queuePath(), JSON.stringify({ rows: [{
      ...row('row-a'), minutes: 60, lock: null, cwd: '/repos/row-a/', agent: { model: 'claude-opus-4-1' },
    }] }))
    await writeFile(lanesPath(), JSON.stringify([{
      name: 'night',
      on: true,
      familyCaps: { opus: 1 },
      modelFamilies: [{ family: 'opus', models: [{ id: 'claude-opus-4-1' }] }],
    }]))

    const result = invokeDepthCheck(60)
    expect(result.status).toBe(0)
    expect(result.stderr).toBe('')
    expect(result.stdout).toBe('night/opus: queue has 60 planned minutes; target 60 for 1x of 60 minutes\n')
  })

  it('still rejects rows that exceed the lane family cap', async () => {
    await writeFile(queuePath(), JSON.stringify({ rows: ['a', 'b'].map(id => ({
      ...row(`row-${id}`), minutes: 60, lock: null, cwd: `/repos/row-${id}/`,
    })) }))
    await writeFile(lanesPath(), JSON.stringify([{
      ...lane,
      familyCaps: { sol: 1 },
      modelFamilies: [{ family: 'sol', models: [{ id: 'gpt-6.1-sol' }] }],
    }]))

    const result = invokeDepthCheck(60)
    expect(result.status).toBe(1)
    expect(result.stdout).toContain('night: model family sol may run at least 2 rows at once; cap is 1\n')
    expect(result.stdout).toContain('night/sol: queue has 120 planned minutes; target 120 for 2x of 60 minutes\n')
  })
})

it('checks serialized and pending rows against the instance lane without --lanes', async () => {
  const { questions, writeConfig } = await import('../src/install-config.js')
  const answers = ['nova', box.root, 'claude', '', 'night@00:00-23:59']
  const config = await questions(async () => answers.shift()!, box.root)
  Object.assign(config.lanes[0]!, { only: ['site'], share: { site: 50 } })
  await writeConfig(config)
  const check = (path: string) => spawnSync(process.execPath, ['--import', 'tsx', bin, 'queue', 'check', path], {
    encoding: 'utf8', timeout: 30_000, env: { ...process.env, HOME: box.root },
  })
  await writeFile(queuePath(), JSON.stringify({ rows: [{ ...row('solo'), lane: undefined, cwd: '/repos/site', project: 'site', selfWork: true }] }))
  const result = check(queuePath())
  expect(result.stdout).toContain('50% row share')
  expect(result.stdout).toContain('10% row cap')
  expect(result.status).toBe(1)
  const pending = join(box.root, 'queue', 'pending')
  await mkdir(pending, { recursive: true })
  const path = join(pending, 'next.json')
  await writeFile(path, JSON.stringify({ lane: 'night', name: 'outside', project: 'other', cwd: join(box.root, 'other'), brief: 'Check', budget_minutes: 5 }))
  expect(check(path).stdout).toContain("outside: queue/pending/next.json#1: project is outside lane night's only list")
})

it.each([
  ['an unreadable log', null],
  ['an empty log', ''],
  ['a malformed committed record', '{"kind":"run.claimed","lane":"day"}\nnot json\n'],
])('checks other lanes while one lane\'s live run has %s', async (_, log) => {
  const { questions, writeConfig } = await import('../src/install-config.js')
  const { claimRun } = await import('../../daemon/src/claim.js')
  const { defaultLocksRoot, machineLocks } = await import('../../../packages/locks/src/index.js')
  const answers = ['nova', box.root, 'claude', '', 'night@00:00-11:59,day@12:00-23:59']
  await writeConfig(await questions(async () => answers.shift()!, box.root))
  const env = { ...process.env, HOME: box.root, XDG_STATE_HOME: join(box.root, 'state') }
  const queued = async (name: string, value: unknown) => {
    await mkdir(join(box.root, 'queue', name), { recursive: true })
    const path = join(box.root, 'queue', name, 'tasks.json')
    await writeFile(path, JSON.stringify(value))
    return path
  }
  const task = { brief: 'Check', budget_minutes: 10, cwd: box.root }
  const night = await queued('night', [{ ...task, name: 'dusk' }])
  const day = await queued('day', [{ ...task, name: 'noon' }])
  const toNight = await queued('pending', [{ ...task, name: 'later', lane: 'night' }])
  const check = (path: string) => spawnSync(process.execPath, ['--import', 'tsx', bin, 'queue', 'check', path], {
    encoding: 'utf8', timeout: 30_000, env,
  })
  const claims = await claimRun(machineLocks({ instance: 'nova', root: defaultLocksRoot(env, box.root) }), 'nova', 'day', 'bad-run')
  try {
    const runFolder = join(box.root, 'state', 'positronic', 'nova', 'runs', 'bad-run')
    const logPath = join(runFolder, 'log.jsonl')
    // A directory at the log path fails to read even when tests run as root.
    if (log === null) {
      await mkdir(logPath, { recursive: true })
    } else {
      await mkdir(runFolder, { recursive: true })
      await writeFile(logPath, log)
    }
    expect(check(night)).toMatchObject({ status: 0, stdout: 'Queue is valid.\n', stderr: '' })
    expect(check(toNight)).toMatchObject({ status: 0, stdout: 'Queue is valid.\n', stderr: '' })
    // The run's own lane cannot be checked: what the run already took is unknown.
    expect(check(day)).toMatchObject({ status: 1, stderr: expect.stringContaining('live run bad-run') })
  } finally {
    await claims.release()
  }
}, 120_000)
