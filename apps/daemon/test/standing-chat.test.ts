import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { defaultLocksRoot, machineLocks } from '../../../packages/locks/src/index.js'
import type { EventDraft } from '../../../packages/deciding/src/index.js'
import { startChat } from '../../cli/src/chat.js'
import { questions } from '../../cli/src/install-config.js'
import { standingChat } from '../src/standing-chat.js'

async function fixture(mode: string, harness = 'claude') {
  const home = await mkdtemp(join(tmpdir(), 'standing-chat-'))
  const folder = join(home, 'repo')
  await mkdir(folder)
  const alias = join(home, 'alias')
  await symlink(folder, alias)
  const answers = ['nova', folder, harness, '', '']
  const config = await questions(async () => answers.shift()!, home)
  const calls: string[][] = []
  const events: EventDraft[] = []
  let now = 1_000_000
  let named = mode === 'queued'
  let working = named
  let lookupDelay = 0
  let onLookup: (() => void) | undefined
  const run = (_program: string, args: string[]) => {
    const call = args.slice(2)
    calls.push(call)
    const result = (value: unknown) => JSON.stringify({ result: value })
    switch (call.slice(0, 2).join(' ')) {
      case 'agent get': return named ? result({ agent: { agent_status: working ? 'working' : 'idle' } }) : '{}'
      case 'agent list': return result({ agents: mode === 'named' || named ? [{ name: 'nova', agent: config.chat.harness, cwd: folder, interactive_ready: true }] : [] })
      case 'workspace list': {
        now += lookupDelay
        const callback = onLookup
        onLookup = undefined
        callback?.()
        if (mode === 'unreadable') return '{}'
        return result({ workspaces: [{ label: 'nova', workspace_id: 'a' }, { label: 'nova', id: 'b' }, { label: 'nova-runner', id: 'run' }, { label: 'nova-helper-desk', id: 'helper' }] })
      }
      case 'pane list': {
        if (mode === 'broken') throw new Error('offline')
        const id = call.at(-1)
        const panes = [
          // A Codex chat must find nothing to adopt, so that only the lock stops a second start.
          { id: 'other', unnamed_agent: { kind: 'codex', cwd: harness === 'codex' ? home : folder } },
          { id: 'wrong', unnamed_agent: { kind: 'claude', cwd: home } },
        ]
        if (id === 'run' || id === 'helper' || (mode !== 'start' && (id === 'b' || mode === 'ambiguous'))) panes.push({ id: String(id), unnamed_agent: { kind: 'claude', cwd: alias } })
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
  const env = { XDG_STATE_HOME: join(home, 'state') }
  const locks = machineLocks({ instance: config.name, root: defaultLocksRoot(env, home) })
  const open = () => standingChat({ config, home, run, locks, root: home, clock: () => now,
    append: async (event) => { events.push(event) } })
  const resolve = () => open().resolver.resolve('chat', 'nova')
  const manualStart = (gitPaths?: () => Promise<readonly string[]>) =>
    startChat(config, run, undefined, gitPaths, home, env)
  return {
    calls, events, resolve, open, manualStart,
    onWorkspaceLookup: (callback: () => void) => { onLookup = callback },
    delayLookup: (ms: number) => { lookupDelay = ms },
    corruptDeadline: () => writeFile(join(home, 'chat-retry-at'), 'invalid'),
    loseChat: () => { named = false; working = false },
    advance: (ms: number) => { now += ms },
    close: () => rm(home, { recursive: true, force: true }),
  }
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
    expect(f.events).toMatchObject([{ kind: 'chat.recovery', outcome: 'refused', why: expect.stringMatching(/\S/) }])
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
    await report.deliver('nova', 'blocked', 'run-1')
    expect(await report.isWaiting('run-1')).toBe(true)
    f.loseChat()
    await report.flush()
    expect(await report.resolver.resolve('chat', 'nova')).toBe('nova')
    await report.deliver('nova', 'blocked', 'run-1')
    await report.flush()
    expect(f.calls.filter(call => call[1] === 'prompt')).toEqual([['agent', 'prompt', 'nova', 'blocked']])
    expect(await report.isSent('run-1')).toBe(true)
  } finally { await f.close() }
})

it('serializes a manual start already in progress with daemon recovery', async () => {
  const f = await fixture('start', 'codex')
  let signalLaunch!: () => void
  let resumeLaunch!: (paths: readonly string[]) => void
  const inLaunch = new Promise<void>(resolve => { signalLaunch = resolve })
  const launchPaths = new Promise<readonly string[]>(resolve => { resumeLaunch = resolve })
  const manual = f.manualStart(() => {
    signalLaunch()
    return launchPaths
  })
  try {
    await inLaunch
    await f.resolve()
    resumeLaunch([])
    await manual
    expect(f.calls.filter(call => call[1] === 'create')).toHaveLength(1)
    expect(f.calls.filter(call => call[1] === 'start')).toHaveLength(1)
  } finally {
    resumeLaunch([])
    try { await manual } finally { await f.close() }
  }
})

it.each(['start', 'adopt', 'refused'])('keeps the whole cooldown after slow %s recovery', async mode => {
  const f = await fixture(mode)
  try {
    f.delayLookup(20_000)
    await f.resolve()
    expect(f.events).toHaveLength(1)
    f.loseChat()
    f.delayLookup(0)
    f.advance(580_000)
    expect(await f.resolve()).toBeNull()
    expect(f.events).toHaveLength(1)
    f.advance(20_000)
    await f.resolve()
    expect(f.events).toHaveLength(2)
  } finally { await f.close() }
})

it('logs and replaces a malformed retry deadline', async () => {
  const f = await fixture('start')
  try {
    await f.corruptDeadline()
    expect(await f.resolve()).toBeNull()
    expect(f.events).toMatchObject([{ kind: 'chat.recovery', outcome: 'refused', why: 'Invalid chat retry deadline' }])
    expect(await f.resolve()).toBeNull()
    f.advance(600_000)
    expect(await f.resolve()).toBe('nova')
  } finally { await f.close() }
})

it('rechecks for a named chat after daemon recovery releases the lock', async () => {
  const f = await fixture('start')
  let manual: Promise<void> | undefined
  f.onWorkspaceLookup(() => { manual ??= f.manualStart() })
  try {
    expect(await f.resolve()).toBe('nova')
    expect(manual).toBeDefined()
    await manual
    expect(f.calls.filter(call => call[1] === 'create')).toHaveLength(1)
    expect(f.calls.filter(call => call[1] === 'start')).toHaveLength(1)
  } finally { await f.close() }
})

it('delivers an immediately available report once and records its delivery', async () => {
  const f = await fixture('start')
  try {
    const report = f.open()
    expect(await report.resolver.resolve('chat', 'nova')).toBe('nova')
    await report.deliver('nova', 'blocked', 'run-1')
    await report.flush()
    expect(f.calls.filter(call => call[1] === 'prompt')).toEqual([['agent', 'prompt', 'nova', 'blocked']])
    expect(await report.isWaiting('run-1')).toBe(false)
    expect(await report.isSent('run-1')).toBe(true)
  } finally { await f.close() }
})
