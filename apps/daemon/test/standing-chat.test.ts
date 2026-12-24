import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { machineLocks } from '../../../packages/locks/src/index.js'
import type { EventDraft } from '../../../packages/deciding/src/index.js'
import { questions } from '../../cli/src/install-config.js'
import { standingChat } from '../src/standing-chat.js'

async function fixture(mode: string) {
  const home = await mkdtemp(join(tmpdir(), 'standing-chat-'))
  const folder = join(home, 'repo')
  await mkdir(folder)
  const alias = join(home, 'alias')
  await symlink(folder, alias)
  const answers = ['nova', folder, 'claude', '', '']
  const config = await questions(async () => answers.shift()!, home)
  const calls: string[][] = []
  const events: EventDraft[] = []
  let now = 1_000_000
  let named = mode === 'queued'
  let working = named
  const run = (_program: string, args: string[]) => {
    const call = args.slice(2)
    calls.push(call)
    const result = (value: unknown) => JSON.stringify({ result: value })
    switch (call.slice(0, 2).join(' ')) {
      case 'agent get': return named ? result({ agent: { agent_status: working ? 'working' : 'idle' } }) : '{}'
      case 'agent list': return result({ agents: mode === 'named' ? [{ name: 'nova' }] : [] })
      case 'workspace list':
        if (mode === 'unreadable') return '{}'
        return result({ workspaces: [{ label: 'nova', workspace_id: 'a' }, { label: 'nova', id: 'b' }] })
      case 'pane list': {
        if (mode === 'broken') throw new Error('offline')
        const id = call.at(-1)
        const panes = [
          { id: 'other', unnamed_agent: { kind: 'codex', cwd: folder } },
          { id: 'wrong', unnamed_agent: { kind: 'claude', cwd: home } },
        ]
        if (mode !== 'start' && (id === 'b' || mode === 'ambiguous')) panes.push({ id: String(id), unnamed_agent: { kind: 'claude', cwd: alias } })
        return result({ panes })
      }
      case 'agent rename':
        if (mode === 'refused') throw new Error('denied')
        named = true
        break
      case 'workspace create': return result({ root_pane: { pane_id: 'fresh' } })
      case 'agent start': named = true
    }
    return '{}'
  }
  const locks = machineLocks({ instance: config.name, root: join(home, 'locks') })
  const open = () => standingChat({ config, home, run, locks, root: home, clock: () => now,
    append: async (event) => { events.push(event) } })
  const resolve = () => open().resolver.resolve('chat', 'nova')
  return { calls, events, resolve, open, loseChat: () => { named = false; working = false }, advance: (ms: number) => { now += ms }, close: () => rm(home, { recursive: true, force: true }) }
}

it.each(['start', 'adopt'])('allows only one concurrent recovery to %s chat', async mode => {
  const f = await fixture(mode)
  try {
    await Promise.all([f.resolve(), f.resolve()])
    expect(await f.resolve()).toBe('nova')
    expect(f.events).toMatchObject([{ kind: 'chat.recovery', outcome: mode === 'start' ? 'started' : 'adopted' }])
    const changes = f.calls.filter(call => ['start', 'rename'].includes(call[1]!))
    if (mode === 'adopt') expect(changes).toEqual([['agent', 'rename', 'b', 'nova']])
    else expect(changes).toEqual([expect.arrayContaining(['start', 'nova', 'claude', '--model', 'claude-opus-5-6', '--effort', 'high'])])
  } finally { await f.close() }
})

it.each(['ambiguous', 'refused', 'unreadable', 'broken'])('holds %s recovery for ten minutes across restarts', async mode => {
  const f = await fixture(mode)
  try {
    expect(await f.resolve()).toBeNull()
    f.advance(599_999)
    expect(await f.resolve()).toBeNull()
    expect(f.events).toMatchObject([{ kind: 'chat.recovery', outcome: 'refused', why: expect.any(String) }])
    expect(f.calls.filter(call => call[1] === 'rename')).toHaveLength(mode === 'refused' ? 1 : 0)
    f.advance(1)
    expect(await f.resolve()).toBeNull()
    expect(f.events).toHaveLength(2)
    expect(f.calls.some(call => call[1] === 'create' || call[1] === 'start')).toBe(false)
  } finally { await f.close() }
})

it('leaves a named chat alone when its turn state is unavailable', async () => {
  const f = await fixture('named')
  try {
    expect(await f.resolve()).toBeNull()
    expect(f.events).toEqual([])
    expect(f.calls.some(call => call[0] === 'workspace')).toBe(false)
  } finally { await f.close() }
})

it('flushes a report queued before a restart once after adoption', async () => {
  const f = await fixture('queued')
  try {
    const report = f.open()
    await report.deliver('nova', 'blocked')
    expect(report.hasPending('blocked')).toBe(true)
    f.loseChat()
    await report.flush()
    expect(await report.resolver.resolve('chat', 'nova')).toBe('nova')
    await report.deliver('nova', 'blocked')
    await report.flush()
    expect(f.calls.filter(call => call[1] === 'prompt')).toEqual([['agent', 'prompt', 'nova', 'blocked']])
    expect(report.takeDelivered('blocked')).toBe(true)
  } finally { await f.close() }
})
