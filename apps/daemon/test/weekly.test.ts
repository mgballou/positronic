import { expect, it, vi } from 'vitest'
import { readFile, rmdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { herdrChatReportBack } from '../src/report-back.js'
import { healthy, row, simulation } from './fixtures/weekly.js'
import { lengthenByRounds } from './support/folded-rounds.js'
import { countEventsLookedAt, countFoldedVisits } from './support/log-reads.js'
import { writeConfig } from '../../cli/src/install-config.js'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { WeeklyController } from '../src/weekly.js'
import { boot, type BootDependencies } from '../src/main.js'
import type { OpenPullRequest } from '../src/path-gate.js'

async function withNoonLane() {
  const s = await simulation()
  s.config.lanes.push({ name: 'noon', at: '11:00', until: '14:00', on: true })
  await writeConfig(s.config)
  const noon = () => boot(['--config', s.config.folder, '--lane', 'noon'], s.options.env, {
    ...s.options.dependencies.daemon, now: () => new Date(2026, 10, 8, 12).getTime(),
  })
  const refusal = async () => JSON.parse(await readFile(join(s.options.env.XDG_STATE_HOME, 'positronic', s.config.name, 'refused.jsonl'), 'utf8')) as unknown
  return { s, noon, refusal }
}

it('refuses a plain lane even before the weekly controller opens its first window', async () => {
  const { s, noon, refusal } = await withNoonLane()
  try {
    await expect(noon()).rejects.toThrow(/already runs weekly-daily.*Stop the weekly controller/)
    expect(await refusal()).toMatchObject({ refused: '2026-11-08-noon', liveRun: 'weekly-daily', liveLane: 'daily' })
  } finally { await s.close() }
})

it('refuses the weekly controller while a plain lane holds the instance', async () => {
  const { s, noon, refusal } = await withNoonLane()
  try {
    await s.controller.close()
    const lane = await noon()
    if ('kind' in lane) throw new Error('Expected a new lane session')
    try {
      await expect(WeeklyController.open(s.options)).rejects.toThrow('already runs 2026-11-08-noon')
      expect(await refusal()).toMatchObject({ refused: 'weekly-daily', liveRun: '2026-11-08-noon', liveLane: 'noon' })
    } finally { await lane.close() }
  } finally { await s.close() }
})

it('reclaims the instance after a weekly controller is killed', async () => {
  const { s, noon } = await withNoonLane()
  await s.controller.close()
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import { WeeklyController } from './apps/daemon/src/weekly.ts'
    await WeeklyController.open({ ...JSON.parse(process.argv[1]), dependencies: { notify: async () => {} } })
    process.send('ready')
    setInterval(() => {}, 1000)
  `, JSON.stringify(s.options)], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
  const exited = once(child, 'exit')
  try {
    const [ready] = await Promise.race([once(child, 'message'), exited])
    expect(ready).toBe('ready')
    await expect(noon()).rejects.toThrow('already runs weekly-daily')
    child.kill('SIGKILL')
    expect(await exited).toEqual([null, 'SIGKILL'])
    await s.restart()
    await expect(noon()).rejects.toThrow('already runs weekly-daily')
  } finally {
    if (!child.killed) child.kill('SIGKILL')
    await exited
    await s.close()
  }
})

it('hands off titles at the boundary, rolls every unstarted row only to matching work types, and retains removed input', async () => {
  const s = await simulation()
  try {
    await s.rows([row(s.root, 'gpu', 'unity', 'claude', true), row(s.root, 'critic', 'critic'), row(s.root, 'code', 'positronic', 'codex')])
    s.health({ ...healthy, gpuBusy: true })
    await s.controller.tick()
    expect(s.launched).toEqual([])
    s.at('09:30:00'); await s.controller.tick()
    expect(s.launched).toEqual(['critic'])
    await s.finish('critic')
    await s.rows([]) // planner removal must not discard pending rows
    s.at('13:00:00'); await s.controller.tick()
    expect(s.controller.state.runs.map(run => run.occurrence.title)).toEqual(['Unity lab', 'Code'])
    expect(s.controller.state.history).toContainEqual(expect.objectContaining({ action: 'rollover', row: 'gpu', target: '2026-11-08-code' }))
    expect(s.launched).not.toContain('code') // fresh GPU wait in successor
    s.at('13:30:00'); await s.controller.tick()
    expect(s.launched).toContain('code')
    expect(s.cleaned).toEqual(['pane-critic'])
    const status = await readFile(join(s.options.directory, 'status.html'), 'utf8')
    expect(status).toContain('unstarted GPU row')
    expect(status).toContain('2026-11-08-code')
    await s.restart()
    s.health(healthy); await s.controller.tick()
    expect(s.launched.filter(id => id === 'code')).toHaveLength(1)
    expect(s.launched).toContain('gpu')
  } finally { await s.close() }
})

it('counts all pools across overlapping runs and replaces legacy Codex six with two', async () => {
  const s = await simulation()
  try {
    await s.rows([
      row(s.root, 'c1', 'critic'), row(s.root, 'c2', 'critic'), row(s.root, 'c3', 'critic'),
      row(s.root, 'x1', 'unity', 'codex'), row(s.root, 'x2', 'unity', 'codex'), row(s.root, 'x3', 'unity', 'codex'),
      row(s.root, 'a1', 'unity', 'agy'), row(s.root, 'a2', 'unity', 'agy'), row(s.root, 'later', 'positronic'),
    ])
    await s.controller.tick()
    expect(s.launched).toEqual(['c1', 'c2', 'x1', 'x2', 'a1'])
    s.at('13:00:00'); await s.controller.tick()
    expect(s.launched).toHaveLength(5)
    expect(s.controller.state.history).toContainEqual(expect.objectContaining({ row: 'later', reason: 'total-cap', until: Date.parse('2026-11-08T17:00:00Z') }))
    await s.finish('c1'); s.at('13:01:00'); await s.controller.tick()
    expect(s.launched).toContain('later')
    expect(s.controller.sessions.size).toBe(2)
  } finally { await s.close() }
})

it('stops and pings after ten minutes of low memory with no running work', async () => {
  const s = await simulation()
  try {
    await s.rows([row(s.root, 'idle-memory')]); s.health({ ...healthy, memoryFreeGB: 1 })
    await s.controller.tick(); s.at('09:09:59'); await s.controller.tick()
    expect(s.messages).toEqual([])
    await s.restart(); s.at('09:10:00'); await s.controller.tick()
    expect(s.launched).toEqual([])
    expect(s.messages).toHaveLength(1)
    expect(s.controller.state.runs[0]?.stopped).toBe('memory-low-no-agents')
    s.at('09:11:00'); s.health(healthy); await s.controller.tick()
    expect(s.launched).toEqual([]) // a stopped run never auto-restarts
  } finally { await s.close() }
})

it('keeps Windows-memory holds and their idle deadline across restart, then alerts once without starting work', async () => {
  const s = await simulation()
  try {
    s.health({ ...healthy, windowsMemoryFreeGB: 364 * 1024 ** 2 / 1e9 })
    await s.rows([row(s.root, 'windows-build')])
    await s.controller.tick()
    s.at('09:09:59'); await s.controller.tick()
    expect(s.messages).toEqual([])
    await s.restart(); s.at('09:10:00'); await s.controller.tick()
    expect(s.controller.state.runs[0]?.stopped).toBe('windows-memory-low-no-agents')
    expect(s.launched).toEqual([])
    expect(s.messages).toHaveLength(1)
    const status = await readFile(join(s.options.directory, 'status.html'), 'utf8')
    expect(status).toContain('windows-memory-low-no-agents')
    expect(status).toContain('2026-11-08T09:10:00.000Z')
    s.at('09:11:00'); s.health({ ...healthy, windowsMemoryFreeGB: 4 }); await s.controller.tick()
    expect(s.launched).toEqual([])
    expect(s.messages).toHaveLength(1)
  } finally { await s.close() }
})

it('preserves running work during host pressure, then starts the idle deadline when the agent finishes', async () => {
  const s = await simulation()
  try {
    await s.rows([row(s.root, 'first')]); await s.controller.tick()
    await s.rows([row(s.root, 'first'), row(s.root, 'waiting')])
    s.health({ ...healthy, windowsMemoryFreeGB: 0.38 })
    s.at('09:01:00'); await s.controller.tick()
    s.at('09:20:00'); await s.controller.tick()
    expect(s.controller.state.runs[0]?.ended).toBe(false)
    expect(s.launched).toEqual(['first'])
    expect(s.controller.state.running.map(row => row.id)).toEqual(['first'])
    await s.finish('first'); s.at('09:21:00'); await s.controller.tick()
    expect(s.controller.state.history).toContainEqual(expect.objectContaining({ reason: 'windows-memory-low-no-agents', until: Date.parse('2026-11-08T09:31:00Z') }))
    s.at('09:25:00'); s.health({ ...healthy, windowsMemoryFreeGB: 2 }); await s.controller.tick()
    expect(s.launched).toEqual(['first', 'waiting'])
    expect(s.messages).toEqual([])
  } finally { await s.close() }
})

it('serializes declared Unity editor/build, Blender GPU and kernel compile resources across windows and restart', async () => {
  const s = await simulation()
  try {
    const heavy = (id: string, type: string, pool: string, gpu = false) => ({ ...row(s.root, id, type, pool, gpu), resource: 'heavy-local' as const })
    await s.rows([
      heavy('unity-editor', 'unity', 'claude'), heavy('unity-build', 'unity', 'claude'),
      row(s.root, 'review', 'critic', 'codex'), heavy('blender', 'positronic', 'codex', true),
      heavy('kernel-compile', 'positronic', 'codex'),
    ])
    await s.controller.tick()
    expect(s.launched).toEqual(['unity-editor', 'review'])
    s.at('13:00:00'); await s.controller.tick()
    expect(s.launched).toEqual(['unity-editor', 'review'])
    expect(s.controller.state.history).toContainEqual(expect.objectContaining({ row: 'blender', reason: 'resource-busy:heavy-local', until: Date.parse('2026-11-08T17:00:00Z') }))
    await s.restart(); await s.controller.tick()
    expect(s.launched).toEqual(['unity-editor', 'review'])
    await s.finish('unity-editor'); s.at('13:01:00'); await s.controller.tick()
    expect(s.launched).toEqual(['unity-editor', 'review', 'unity-build'])
    await s.finish('unity-build'); s.at('13:02:00'); await s.controller.tick()
    expect(s.launched).toContain('blender')
    expect(s.launched).not.toContain('kernel-compile')
    await s.finish('blender'); s.at('13:03:00'); await s.controller.tick()
    expect(s.launched).toContain('kernel-compile')
  } finally { await s.close() }
})

it('keeps class routing while the separate resource holds heavy work, including after restart', async () => {
  const s = await simulation()
  try {
    s.config.taskAgents = { default: { kind: 'claude', pool: 'claude' }, byClass: {
      render: { kind: 'codex', model: 'gpt-5.5', pool: 'codex' }, research: { kind: 'claude', pool: 'claude' },
    } }
    await writeConfig(s.config)
    const first = { ...row(s.root, 'render-heavy'), class: 'render', resource: 'heavy-local' as const }
    const second = { ...row(s.root, 'research-heavy'), class: 'research', resource: 'heavy-local' as const }
    const ordinary = { ...row(s.root, 'render-light'), class: 'render' }
    delete first.agent; delete second.agent; delete ordinary.agent
    await s.rows([first, second, ordinary]); await s.controller.tick()
    expect(s.launched).toEqual(['render-heavy', 'render-light'])
    expect(s.controller.state.running.map(row => row.pool)).toEqual(['codex', 'codex'])
    await s.restart(); await s.controller.tick()
    expect(s.launched).not.toContain('research-heavy')
    await s.finish('render-heavy'); s.at('09:01:00'); await s.controller.tick()
    expect(s.launched).toContain('research-heavy')
    expect(s.controller.state.running.find(row => row.id === 'research-heavy')?.pool).toBe('claude')
  } finally { await s.close() }
})

it('offloads once on low disk, preserves running work, and pings if space remains low', async () => {
  const s = await simulation()
  try {
    await s.rows([row(s.root, 'first'), row(s.root, 'second')])
    s.template.caps.total = 1
    await s.controller.tick()
    s.health({ ...healthy, diskFreeGB: 39 }); s.at('09:01:00'); await s.controller.tick()
    expect(s.offloads).toBe(1)
    expect(s.messages).toHaveLength(1)
    expect([...s.controller.sessions.values()][0]?.state.running).toHaveLength(1)
    s.at('09:02:00'); await s.controller.tick()
    expect(s.offloads).toBe(1)
    expect(s.launched).toEqual(['first'])
  } finally { await s.close() }
})

it('records dirty panes as kept and retains the hourly backstop', async () => {
  const s = await simulation()
  try {
    await s.rows([row(s.root, 'dirty')]); await s.controller.tick(); await s.finish('dirty')
    s.at('13:00:00'); await s.controller.tick()
    expect(s.controller.state.history).toContainEqual(expect.objectContaining({ action: 'kept-pane', reason: 'kept: uncommitted work' }))
    expect(s.sweeps).toBe(1)
  } finally { await s.close() }
})

it('honors a row cap exception without creating a second source of defaults', async () => {
  const s = await simulation()
  try {
    const third = { ...row(s.root, 'third', 'unity', 'codex'), capsException: { reason: 'explicit approval', pools: { codex: 3 } } }
    await s.rows([row(s.root, 'first', 'unity', 'codex'), row(s.root, 'second', 'unity', 'codex'), third])
    await s.controller.tick()
    expect(s.launched).toEqual(['first', 'second', 'third'])
    expect(s.probes).toBe(7) // one sustained-health sample plus a pair at each launch boundary
  } finally { await s.close() }
})

it('rolls a GPU row past a run that does not allow its type, without dropping it', async () => {
  const s = await simulation()
  try {
    s.template.runs[1]!.workTypes = ['arcade', 'positronic']
    await s.restart()
    await s.rows([row(s.root, 'gpu', 'unity', 'claude', true)])
    s.health({ ...healthy, gpuBusy: true }); await s.controller.tick()
    s.at('13:00:00'); await s.controller.tick()
    expect(s.controller.state.history).toContainEqual(expect.objectContaining({ action: 'rollover', row: 'gpu', target: '2026-11-15-unity' }))
    expect(s.launched).toEqual([])
    expect(s.controller.state.rows.map(row => row.id)).toEqual(['gpu'])
  } finally { await s.close() }
})

it('does not ping after offload clears disk, and never restarts the stopped run', async () => {
  const s = await simulation()
  try {
    s.options.dependencies.offload = async () => { s.health(healthy) }
    await s.rows([row(s.root, 'disk')]); s.health({ ...healthy, diskFreeGB: 39 })
    await s.controller.tick(); s.at('09:01:00'); await s.controller.tick()
    expect(s.messages).toEqual([])
    expect(s.launched).toEqual([])
    expect(s.controller.state.runs[0]?.stopped).toBe('disk-low')
  } finally { await s.close() }
})

it('rejects an unknown planner work type, alerts once across restart, and keeps valid rows running', async () => {
  const s = await simulation()
  try {
    await s.rows([row(s.root, 'bad', 'unknown'), row(s.root, 'good')])
    await s.controller.tick()
    expect(s.launched).toEqual(['good'])
    expect(s.messages).toHaveLength(1)
    expect(s.controller.state.rows.map(row => row.id)).toEqual(['good'])
    expect(s.controller.state.history).toContainEqual(expect.objectContaining({ action: 'rejected', row: 'bad', reason: 'Unknown work type: unknown' }))
    expect(await readFile(join(s.options.directory, 'status.html'), 'utf8')).toContain('Unknown work type: unknown')
    await s.restart(); s.at('09:01:00'); await s.controller.tick()
    expect(s.messages).toHaveLength(1)
    expect(s.launched).toEqual(['good'])
    await s.rows([row(s.root, 'bad', 'critic')]); await s.controller.tick()
    expect(s.launched).toEqual(['good', 'bad'])
    expect(s.controller.state.refusals.every(refusal => !refusal.active)).toBe(true)
  } finally { await s.close() }
})

it('rejects a weekly row whose agent link names a role and no model, and starts one whose role link names a model', async () => {
  // weekly rows reuse the queue row's agent, and nothing resolves a role to a model at start.
  const s = await simulation()
  try {
    const roleOnly = { ...row(s.root, 'role-only'), agent: { kind: 'claude' as const, pool: 'claude', role: 'reviewer' } }
    const roleChain = { ...row(s.root, 'role-chain'), agent: [{ kind: 'claude' as const, pool: 'claude', model: 'claude-sonnet-5-5' }, { kind: 'claude' as const, pool: 'claude', role: 'reviewer' }] }
    const roleModel = { ...row(s.root, 'role-model'), agent: { kind: 'claude' as const, pool: 'claude', role: 'reviewer', model: 'claude-sonnet-5-5' } }
    await s.rows([roleOnly, roleChain, roleModel])
    await s.controller.tick()
    expect(s.launched).toEqual(['role-model'])
    expect(s.controller.state.rows.map(row => row.id)).toEqual(['role-model'])
    expect(s.controller.state.history).toContainEqual(expect.objectContaining({ action: 'rejected', row: 'role-only',
      reason: 'agent.role "reviewer" names no model, and nothing resolves a role to a model at start' }))
    expect(s.controller.state.history).toContainEqual(expect.objectContaining({ action: 'rejected', row: 'role-chain',
      reason: 'agent[1].role "reviewer" names no model, and nothing resolves a role to a model at start' }))
  } finally { await s.close() }
})

it('isolates malformed rows and duplicate IDs, and survives a malformed planner file', async () => {
  const s = await simulation()
  try {
    const good = row(s.root, 'good'), duplicate = row(s.root, 'duplicate')
    await s.rows([good, duplicate]) // creates the valid working directories
    await writeFile(s.queue, JSON.stringify({ rows: [{ id: 'broken' }, duplicate, good, duplicate] }))
    await s.controller.tick()
    expect(s.launched).toEqual(['good'])
    expect(s.messages).toHaveLength(2)
    await writeFile(s.queue, 'broken JSON')
    s.at('09:01:00'); await s.controller.tick(); await s.controller.tick()
    expect(s.messages).toHaveLength(3)
    expect([...s.controller.sessions.values()][0]?.state.running).toHaveLength(1)
  } finally { await s.close() }
})

it('holds active swap and sustained load past ten minutes without ending the run or disturbing running work', async () => {
  const s = await simulation()
  try {
    await s.rows([row(s.root, 'running')]); await s.controller.tick()
    await s.rows([row(s.root, 'running'), row(s.root, 'pending')])
    s.health({ ...healthy, swapPagesPerSecond: 2 }); s.at('09:01:00'); await s.controller.tick()
    s.at('09:12:00'); await s.controller.tick()
    expect(s.launched).toEqual(['running'])
    expect(s.controller.state.runs[0]).toMatchObject({ ended: false, stopped: null })
    expect([...s.controller.sessions.values()][0]?.state.running).toHaveLength(1)
    expect(s.messages).toEqual([])
    s.health({ ...healthy, load: 20 }); s.at('09:13:00'); await s.controller.tick()
    // The initial load observation period still permits starts.
    expect(s.launched).toEqual(['running', 'pending'])
    await s.rows([row(s.root, 'later')])
    s.at('09:23:00'); await s.controller.tick(); s.at('09:34:00'); await s.controller.tick()
    expect(s.controller.state.runs[0]).toMatchObject({ ended: false, stopped: null })
    expect(s.launched).not.toContain('later')
    expect(s.controller.state.history).toContainEqual(expect.objectContaining({ action: 'wait', reason: 'sustained-high-load' }))
    await s.finish('running'); s.health(healthy); s.at('09:35:00'); await s.controller.tick()
    expect(s.launched).toContain('later')
  } finally { await s.close() }
})

it('retains failed planner alerts and retries once the bounded delivery interval expires', async () => {
  const s = await simulation()
  let attempts = 0
  try {
    s.options.dependencies.notify = async body => { attempts++; if (attempts === 1) throw new Error('desk unavailable'); s.messages.push(body) }
    await s.rows([row(s.root, 'bad', 'unknown')]); await s.controller.tick()
    expect(s.controller.state.refusals[0]?.notified).toBe(false)
    await s.restart(); s.at('09:00:59'); await s.controller.tick()
    expect(attempts).toBe(1)
    s.at('09:01:00'); await s.controller.tick(); s.at('09:02:00'); await s.controller.tick()
    expect(attempts).toBe(2)
    expect(s.messages).toHaveLength(1)
    expect(s.controller.state.history.filter(event => event.action === 'rejected')).toHaveLength(1)
  } finally { await s.close() }
})

it.each(['planner refusal', 'low-memory stop'])('does not duplicate a flushed %s on retry after restart', async (source) => {
  const s = await simulation()
  try {
    let refuse = true
    const report = () => herdrChatReportBack(s.options.config, join(s.root, 'chat-reports'), (_program, args) => {
      if (args.includes('get')) return '{"result":{"agent":{"agent_status":"idle"}}}'
      if (refuse) throw new Error('pane refused')
      s.messages.push(args.at(-1)!)
      return '{}'
    })
    s.options.dependencies.notify = (body, id?: string) => report().deliver(s.options.config.name, body, id)
    const planner = source === 'planner refusal'
    await s.rows([planner ? row(s.root, 'bad', 'unknown') : row(s.root, 'idle-memory')])
    if (!planner) s.health({ ...healthy, memoryFreeGB: 1 })
    await s.controller.tick()
    if (!planner) { s.at('09:10:00'); await s.controller.tick() }
    expect(s.messages).toEqual([])
    await s.restart()
    refuse = false
    await report().flush()
    expect(s.messages).toHaveLength(1)
    s.at(planner ? '09:01:00' : '09:11:00')
    await s.controller.tick()
    expect(s.messages).toHaveLength(1)
  } finally { await s.close() }
})

it('carries a sustained-load hold into the adjacent run and resumes when load clears', async () => {
  const s = await simulation()
  try {
    await s.rows([row(s.root, 'code', 'positronic')])
    s.health({ ...healthy, load: 20 }); s.at('12:40:00'); await s.controller.tick()
    s.at('12:50:00'); await s.controller.tick(); s.at('13:00:00'); await s.controller.tick()
    expect(s.launched).toEqual([])
    expect(s.controller.state.runs[1]).toMatchObject({ ended: false, stopped: null })
    expect(s.controller.state.history).toContainEqual(expect.objectContaining({ run: '2026-11-08-code', reason: 'sustained-high-load', action: 'wait' }))
    expect(s.messages).toEqual([])
    s.health(healthy); s.at('13:01:00'); await s.controller.tick()
    expect(s.launched).toEqual(['code'])
  } finally { await s.close() }
})

it('says a weekly row waits for its missing folder, not for its pool', async () => {
  const s = await simulation()
  try {
    await s.rows([row(s.root, 'lost', 'unity')])
    await rmdir(join(s.root, 'lost')) // the fixture makes every row's folder
    await s.controller.tick()
    expect(s.launched).toEqual([])
    expect(s.controller.state.history).toContainEqual(expect.objectContaining({ row: 'lost', action: 'wait', reason: expect.stringMatching(/^missing-folder: /) }))
  } finally { await s.close() }
})

it('holds a weekly row whose paths overlap an open pull request, starts the others, and starts it once the pull request merges', async () => {
  const s = await simulation()
  try {
    let open: readonly OpenPullRequest[] = [{ number: 7, branch: 'other-work', files: ['src/a/x.ts'] }]
    // The weekly route goes through `admit`, not `nextDecision`.
    Object.assign(s.options.dependencies.daemon, { pullRequests: async () => open } satisfies Pick<BootDependencies, 'pullRequests'>)
    await s.rows([{ ...row(s.root, 'blocked', 'unity'), paths: ['src/a'] }, { ...row(s.root, 'free', 'unity'), paths: ['src/c'] }])
    await s.controller.tick()
    expect(s.launched).toEqual(['free'])
    expect(s.controller.state.history).toContainEqual(expect.objectContaining({ row: 'blocked', action: 'wait', reason: 'paths-overlap: pull request #7 is open on the same path' }))

    open = [] // the pull request merged
    s.at('09:01:00'); await s.controller.tick()
    expect(s.launched).toEqual(['free', 'blocked'])
  } finally { await s.close() }
})

it.each(['FAIL', undefined] as const)('names the review and its %s verdict in weekly wait history', async (verdict) => {
  const s = await simulation()
  try {
    await s.rows([
      row(s.root, 'review'),
      { ...row(s.root, 'deploy'), preconditions: [{ kind: 'after-pass', tasks: ['review'] }] },
    ])
    await s.controller.tick()
    expect(s.launched).toEqual(['review'])
    await s.finish('review', verdict)
    s.at('09:01:00'); await s.controller.tick()
    expect(s.launched).toEqual(['review'])
    const wait = s.controller.state.history.findLast(event => event.action === 'wait' && event.row === 'deploy')
    expect(wait?.reason).toBe(`review: ${verdict ?? 'missing verdict'} (after-pass requires PASS)`)
  } finally { await s.close() }
})

it('asks once across a weekly restart and closes the old window at its cutoff', async () => {
  const s = await simulation()
  try {
    const prompts: string[] = []
    Object.assign(s.options.dependencies.daemon, {
      sendPrompt: async (name, body) => { if (/wrap up/i.test(body)) prompts.push(name) },
    } satisfies Pick<BootDependencies, 'sendPrompt'>)
    await s.rows([row(s.root, 'unfinished')])
    await s.controller.tick()
    s.at('13:00:00')
    await s.controller.tick()
    expect(prompts).toEqual(['unfinished'])
    await s.restart()
    s.at('13:29:59')
    await s.controller.tick()
    expect(prompts).toEqual(['unfinished'])
    expect(s.controller.state.runs[0]?.closed).toBe(false)
    const session = [...s.controller.sessions.values()].find(item => item.state.running.length > 0)!
    s.at('13:30:00')
    await s.controller.tick()
    expect(s.controller.state.runs[0]?.closed).toBe(true)
    expect(session.state.abandoned).toMatchObject([{ task: 'unfinished', why: 'deadline' }])
    expect(session.state.phase).toBe('idle')
    expect(session.state.recap?.localPath).toBeDefined()
    expect(await readFile(session.state.recap!.localPath!, 'utf8')).toContain('unfinished')
  } finally { await s.close() }
})

it('says why a row waits for a longer window, starts the short row behind it, and rejects a row no window can hold', async () => {
  const s = await simulation()
  try {
    s.at('12:15:00')
    await s.rows([{ ...row(s.root, 'late', 'unity', 'claude', true), minutes: 60 }, row(s.root, 'short'), { ...row(s.root, 'endless'), minutes: 240 }])
    s.health({ ...healthy, gpuBusy: true }) // a GPU wait would hold every row behind it
    await s.controller.tick()
    expect(s.launched).toEqual(['short'])
    expect(s.controller.state.history).toContainEqual(expect.objectContaining({ row: 'late', action: 'wait', reason: 'past-the-deadline' }))
    expect(s.controller.state.rows.map(row => row.id)).toEqual(['late', 'short'])
    expect(s.messages).toEqual([expect.stringContaining('Row needs 240 minutes, and the longest unity window is 240')])
    s.health(healthy); s.at('13:00:00'); await s.controller.tick()
    expect(s.launched).toEqual(['short', 'late'])
  } finally { await s.close() }
})

it.each([
  [{ only: ['docs'] }, { project: 'site' }, 'only list'],
  [{ share: { site: 50 } }, { project: 'site' }, '50% row share'],
  [{}, { selfWork: true }, '10% row cap'],
] as const)('holds scheduled work under lane rules %j', async (rules, fields, reason) => {
  const s = await simulation()
  try {
    Object.assign(s.config.lanes[0]!, rules)
    await writeConfig(s.config)
    await s.rows([{ ...row(s.root, 'held-row'), ...fields, cwd: join(s.root, 'project' in fields ? fields.project : 'held-row') }])
    await s.controller.tick()
    expect(s.launched).toEqual([])
    expect(s.controller.state.history).toContainEqual(expect.objectContaining({ row: 'held-row', reason: expect.stringContaining(reason) }))
  } finally { await s.close() }
})

it('loads scheduled rows that fit the lane limits only together', async () => {
  const s = await simulation()
  try {
    Object.assign(s.config.lanes[0]!, { share: { site: 50 }, selfWorkCapPct: 50 })
    await writeConfig(s.config)
    await s.rows([
      { ...row(s.root, 'alpha-row'), project: 'site', selfWork: true, cwd: join(s.root, 'site') },
      { ...row(s.root, 'beta-row'), project: 'docs', selfWork: true, cwd: join(s.root, 'docs') },
      { ...row(s.root, 'gamma-row'), project: 'site', cwd: join(s.root, 'site') },
    ])
    await s.controller.tick()
    const events = await s.controller.sessions.values().next().value!.log.events()
    expect(events.flatMap(event => event.kind === 'queue.loaded' ? event.tasks.map(task => task.id) : [])).toEqual(['beta-row', 'gamma-row'])
    expect(s.controller.state.history).toContainEqual(expect.objectContaining({ row: 'alpha-row', action: 'rejected' }))
  } finally { await s.close() }
})

it('looks at no more of a long log than of a short one on a quiet tick', async () => {
  const s = await simulation()
  try {
    const waiting = { ...row(s.root, 'waiting'), preconditions: [{ kind: 'signal' as const, source: 'meter', match: { kind: 'event-kind' as const, is: 'free' } }] }
    await s.rows([row(s.root, 'working'), waiting])
    await s.controller.tick()
    expect(s.launched).toEqual(['working'])
    const { log } = [...s.controller.sessions.values()][0]!
    const quietTicks = async () => {
      // The screen never changes, so supervision asks what it asks and then leaves the row alone.
      for (let i = 0; i < 30; i++) await s.controller.tick()
      const folded = countFoldedVisits()
      await s.controller.tick()
      folded.visits()
      const looked = countEventsLookedAt(), before = (await log.events()).length
      for (let i = 0; i < 10; i++) await s.controller.tick()
      folded.stop()
      expect(await log.events()).toHaveLength(before)
      const count = looked()
      vi.restoreAllMocks()
      return { count, before, visits: folded.visits() }
    }
    const lengthen = (rounds: number) => lengthenByRounds(log, rounds, Date.parse('2026-11-08T09:00:00Z'), s.config.folder)
    await lengthen(5)
    const short = await quietTicks()
    await lengthen(100)
    const long = await quietTicks()
    expect(long.before).toBeGreaterThan(short.before + 2_000)
    expect(long.count).toBe(short.count)
    expect(long.visits).toEqual(short.visits)
  } finally { vi.restoreAllMocks(); await s.close() }
})

const switchLane = (s: Awaited<ReturnType<typeof simulation>>, on: boolean) =>
  writeConfig({ ...s.config, lanes: s.config.lanes.map(lane => ({ ...lane, on })) })
const lowDisk = { ...healthy, diskFreeGB: 39 }
const STILL_LOW = 'Run stopped: disk space still low after offload.'

it('gives work draining into a disabled lane\'s next window its own offload and alert', async () => {
  const s = await simulation()
  try {
    await s.rows([row(s.root, 'first')])
    await s.controller.tick()
    expect(s.launched).toEqual(['first'])
    s.health(lowDisk); s.at('12:59:00'); await s.controller.tick()
    expect([s.offloads, s.messages]).toEqual([1, [STILL_LOW]])
    await switchLane(s, false)

    s.health(healthy)
    for (const time of ['13:00:00', '13:00:30']) { s.at(time); await s.controller.tick() }
    expect(s.offloads).toBe(1) // space is back
    s.health(lowDisk)
    for (const time of ['13:01:00', '13:02:00']) { s.at(time); await s.controller.tick() }
    expect([s.offloads, s.messages]).toEqual([2, [STILL_LOW, STILL_LOW]])

    // The window's offload is spent, whatever a restart forgets.
    await s.restart()
    s.at('13:03:00'); await s.controller.tick()
    expect([s.offloads, s.messages]).toEqual([2, [STILL_LOW, STILL_LOW]])
    expect(s.controller.state.running.map(item => item.id)).toEqual(['first'])
  } finally { await s.close() }
})

it.each([true, false])('checks the disk for work draining after the last window (lane on: %s)', async on => {
  const s = await simulation()
  try {
    await s.rows([row(s.root, 'last', 'arcade')])
    s.at('16:29:00'); await s.controller.tick()
    expect(s.launched).toEqual(['last'])
    await switchLane(s, on)
    s.at('17:00:00'); await s.controller.tick()
    expect(s.offloads).toBe(0)

    s.health(lowDisk)
    for (const time of ['17:01:00', '17:02:00']) { s.at(time); await s.controller.tick() }
    expect([s.offloads, s.messages]).toEqual([1, [STILL_LOW]])
    expect(s.controller.state.running.map(item => item.id)).toEqual(['last'])

    const probes = s.probes
    await s.finish('last')
    s.at('17:03:00'); await s.controller.tick()
    s.at('17:04:00'); await s.controller.tick()
    expect(s.probes).toBe(probes) // nothing runs, so nothing is checked
  } finally { await s.close() }
})

it('sends one alert each time the config cannot be read, and holds starts until it can', async () => {
  const s = await simulation()
  try {
    const file = join(s.config.folder, 'positronic.config.json')
    await s.rows([row(s.root, 'first')])
    await writeFile(file, '{')
    await s.controller.tick()
    s.at('09:02:00'); await s.controller.tick()
    await s.restart()
    s.at('09:04:00'); await s.controller.tick()
    expect(s.messages).toEqual([expect.stringMatching(/^Lane daily holds every start: .*positronic\.config\.json.* cannot be read/)])
    expect(s.launched).toEqual([])

    await writeConfig(s.config)
    s.at('09:05:00'); await s.controller.tick()
    expect(s.launched).toEqual(['first'])
    expect(s.controller.state.refusals).toEqual([])

    await writeFile(file, '{')
    s.at('09:06:00'); await s.controller.tick()
    expect(s.messages).toHaveLength(2)
  } finally { await s.close() }
})
