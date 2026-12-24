import { execFileSync } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { abandon, handoffWorktreePath, integrationLanePool, retry as retryHandoff, startHandoff } from '@positronic/runtime'
import { describe, expect, it } from 'vitest'

import { taskRoleBounds } from '@positronic/deciding'

import type { HerdrRun } from '@positronic/runtime'

import { handoffHarness } from '../src/handoff-runtime.js'
import { questions, type InstallConfig } from '../src/install-config.js'

const configForTest = async (): Promise<InstallConfig> => {
  const answers = ['night-instance', '/tmp/night-instance', 'claude', 'codex', '']
  const config = await questions(async () => answers.shift() ?? '', '/tmp/night-home')
  return {
    ...config,
    integrations: [{
      name: 'codex-private',
      harness: 'codex',
      modelFamilies: ['gpt'],
      configRoots: { codex: '/tmp/night-home/isolated-codex' },
    }],
  }
}

const TEST_REPO = process.cwd()

/** What closing asks of Herdr: the one workspace, under the label it was created with, and no agents. */
const listsOnly = (args: string[], workspace: string, label: string): string => {
  if (!args.includes('list')) return '{}'
  if (args.includes('workspace')) return JSON.stringify({ result: { workspaces: [{ workspace_id: workspace, label }] } })
  return args.includes('agent') ? JSON.stringify({ result: { agents: [] } }) : '{}'
}

const fakeGit = (calls: string[][]) => (_program: string, args: string[]): string => {
  calls.push(args)
  if (args.includes('add')) mkdirSync(args.at(-1) ?? '', { recursive: true })
  if (args.includes('remove')) rmSync(args.at(-1) ?? '', { recursive: true, force: true })
  return args.includes('--show-toplevel') ? TEST_REPO : ''
}

const tempState = async (): Promise<string> => mkdtemp(join(tmpdir(), 'positronic-handoff-runtime-'))

describe('production handoff harness port', () => {
  it('waits for Codex readiness before prompting, then stops and resumes the same agent', async () => {
    const calls: string[][] = []
    const gitCalls: string[][] = []
    const stateDirectory = await tempState()
    let paneReads = 0
    const run: HerdrRun = (_program, args) => {
      calls.push(args)
      if (args.includes('workspace') && args.includes('create')) {
        return JSON.stringify({ result: { root_pane: { pane_id: 'pane-41' }, workspace: { workspace_id: 'workspace-41' } } })
      }
      if (args.includes('pane') && args.includes('list')) return JSON.stringify({ result: { panes: [{ pane_id: 'pane-41' }] } })
      if (args.includes('pane') && args.includes('read')) {
        paneReads += 1
        return paneReads === 1 ? '' : '• Done reading the brief\n› Ask Codex to do anything\n'
      }
      if (args.includes('agent') && args.includes('get')) return JSON.stringify({ result: { agent: { agent_status: 'working' } } })
      return '{}'
    }
    const config = await configForTest()
    const port = handoffHarness(config, 'codex', run, fakeGit(gitCalls), stateDirectory)
    try {
      const launchStartedAt = Date.now()
      const started = await port.start({
        id: 'h-abc123', harness: 'codex', repo: TEST_REPO, ask: 'Build the ticket', stops: ['review'],
        model: 'gpt-5.3-codex', integrationLane: 'codex-private',
      })
      expect(started).toEqual({ sessionId: 'h-abc123', readiness: 'verified' })
      const session = typeof started === 'string' ? started : started.sessionId
      if (session === null) throw new Error('verified handoff did not return a session id')
      await port.stop(session, 'review')
      await port.resume(session, 'Continue with the review notes')

      const worktree = await handoffWorktreePath(stateDirectory, 'night-instance', TEST_REPO, 'h-abc123', fakeGit(gitCalls))
      expect(session).toBe('h-abc123')
      expect(Date.now() - launchStartedAt).toBeGreaterThanOrEqual(200)
      expect(gitCalls).toContainEqual(['-C', TEST_REPO, 'worktree', 'add', '--detach', worktree])
      expect(calls[0]).toEqual(expect.arrayContaining([
        '--session', 'night-instance', 'workspace', 'create', '--cwd', worktree, '--label', 'h-abc123',
        '--env', 'CODEX_HOME=/tmp/night-home/isolated-codex',
      ]))
      expect(calls[1]).toEqual(expect.arrayContaining([
        '--session', 'night-instance', 'agent', 'start', 'h-abc123', '--kind', 'codex', '--pane', 'pane-41',
        '--', '--approve-for-me', '-m', 'gpt-5.3-codex',
      ]))
      expect(paneReads).toBeGreaterThanOrEqual(2)
      expect(calls.some((args) => args.includes('prompt') && args.includes(`Build the ticket\n\n${taskRoleBounds('night-instance')}`))).toBe(true)
      expect(calls.some((args) => args.includes('send-keys') && args.includes('ctrl+c'))).toBe(true)
      expect(calls.at(-1)).toEqual(['--session', 'night-instance', 'agent', 'prompt', 'h-abc123', 'Continue with the review notes'])
    } finally { await rm(stateDirectory, { recursive: true, force: true }) }
  })
})

describe('handoff launch effort', () => {
  const startedWith = async (effort: string | undefined): Promise<readonly string[]> => {
    const calls: string[][] = []
    const stateDirectory = await tempState()
    let paneReads = 0
    const run: HerdrRun = (_program, args) => {
      calls.push(args)
      if (args.includes('workspace') && args.includes('create')) {
        return JSON.stringify({ result: { root_pane: { pane_id: 'pane-51' }, workspace: { workspace_id: 'workspace-51' } } })
      }
      if (args.includes('pane') && args.includes('list')) return JSON.stringify({ result: { panes: [{ pane_id: 'pane-51' }] } })
      if (args.includes('pane') && args.includes('read')) {
        paneReads += 1
        return paneReads === 1 ? '' : '• Done reading the brief\n› Ask Codex to do anything\n'
      }
      return '{}'
    }
    try {
      const port = handoffHarness(await configForTest(), 'codex', run, fakeGit([]), stateDirectory)
      await port.start({
        id: 'h-ef0001', harness: 'codex', repo: TEST_REPO, ask: 'Build the ticket', stops: [],
        model: 'gpt-5.3-codex', integrationLane: 'codex-private',
        ...(effort === undefined ? {} : { effort }),
      } as Parameters<typeof port.start>[0])
      const launch = calls.find((args) => args.includes('agent') && args.includes('start'))
      if (launch === undefined) throw new Error('the handoff never started an agent')
      return launch.slice(launch.indexOf('--') + 1)
    } finally { await rm(stateDirectory, { recursive: true, force: true }) }
  }

  it('passes the requested effort to the harness start, after the adapter\'s own arguments', async () => {
    expect(await startedWith('high')).toEqual(['--approve-for-me', '-m', 'gpt-5.3-codex', '-c', 'model_reasoning_effort="high"'])
  })

  it('starts as before when no effort is requested', async () => {
    expect(await startedWith(undefined)).toEqual(['--approve-for-me', '-m', 'gpt-5.3-codex'])
  })
})

describe('handoff failed start cleanup', () => {
  it('closes the created workspace and discards its worktree if managed agent start fails', async () => {
    const calls: string[][] = []
    const gitCalls: string[][] = []
    const stateDirectory = await tempState()
    const run: HerdrRun = (_program, args) => {
      calls.push(args)
      if (args.includes('workspace') && args.includes('create')) {
        return JSON.stringify({ result: { root_pane: { pane_id: 'pane-41' }, workspace_id: 'workspace-41' } })
      }
      if (args.includes('agent') && args.includes('start')) throw new Error('managed start failed')
      return listsOnly(args, 'workspace-41', 'h-abc123')
    }
    const port = handoffHarness(await configForTest(), 'codex', run, fakeGit(gitCalls), stateDirectory)
    try {
      await expect(port.start({
        id: 'h-abc123', harness: 'codex', repo: TEST_REPO, ask: 'Build', stops: [], model: '',
        integrationLane: 'codex-private',
      })).rejects.toThrow('managed start failed')
      expect(calls.at(-1)).toEqual(['--session', 'night-instance', 'workspace', 'close', 'workspace-41'])
      expect(gitCalls.at(-1)).toEqual(['-C', TEST_REPO, 'worktree', 'remove', '--force', expect.any(String)])
    } finally { await rm(stateDirectory, { recursive: true, force: true }) }
  })
})

describe('handoff retry after a failed restart', () => {
  it.each(['workspace failure', 'blocked readiness'])('keeps uncommitted work through a restart and retries after %s', async (failure) => {
    const stateDirectory = await tempState()
    const repo = join(stateDirectory, 'project')
    const git = (program: string, args: string[]): string => execFileSync(program, args, { encoding: 'utf8' })
    try {
      git('git', ['init', '-q', repo])
      git('git', ['-C', repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
        '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'fixture'])
      let failing = false
      const run: HerdrRun = (_program, args) => {
        if (args.includes('workspace') && args.includes('create')) {
          if (failing && failure === 'workspace failure') throw new Error('workspace unavailable')
          return JSON.stringify({ result: { root_pane: { pane_id: 'pane-retry' }, workspace_id: 'workspace-retry' } })
        }
        if (args.includes('pane') && args.includes('list')) return JSON.stringify({ result: { panes: [{ pane_id: 'pane-retry' }] } })
        if (args.includes('pane') && args.includes('read')) return failing
          ? 'Signing in with the browser...\nclick this link to log in\n'
          : '• Done reading the brief\n› Ask Codex to do anything\n'
        return listsOnly(args, 'workspace-retry', 'build-row')
      }
      const config = await configForTest()
      const ports = {
        harness: handoffHarness(config, 'codex', run, git, stateDirectory),
        reportBack: { resolver: { resolve: () => null }, deliver: async () => undefined },
      }
      const recordPath = join(stateDirectory, 'handoff.json')
      const request = {
        id: 'build-row', harness: 'codex', repo, ask: 'Build', stops: [], integrationLane: 'codex-private',
        recordPath, returnAddress: { role: 'chat' as const, instance: config.name },
        model: { requested: null, resolved: null, resolution: 'unresolved' as const },
        pool: integrationLanePool('codex-private', null),
      }
      expect((await startHandoff(request, ports)).record.state).toBe('working')
      const worktree = await handoffWorktreePath(stateDirectory, config.name, repo, request.id, git)
      const draft = join(worktree, 'draft.txt')
      await writeFile(draft, 'unfinished work\n')
      await abandon(recordPath)

      failing = true
      const restart = startHandoff({ ...request, replaceStopped: true }, ports)
      if (failure === 'workspace failure') await expect(restart).rejects.toThrow('workspace unavailable')
      else expect((await restart).record.handoff.failure?.operation).toBe('start')
      expect(await readFile(draft, 'utf8')).toBe('unfinished work\n')

      const failedRetry = retryHandoff(recordPath, ports)
      if (failure === 'workspace failure') await expect(failedRetry).rejects.toThrow('workspace unavailable')
      else expect((await failedRetry).handoff.failure?.attempts).toBe(2)
      expect(await readFile(draft, 'utf8')).toBe('unfinished work\n')
      failing = false
      expect((await retryHandoff(recordPath, ports)).state).toBe('working')
      expect(await readFile(draft, 'utf8')).toBe('unfinished work\n')
    } finally { await rm(stateDirectory, { recursive: true, force: true }) }
  })

})

describe('handoff retry after failed cleanup', () => {
  it('retries through the production harness port with real git after cleanup leaves an owned worktree', async () => {
    const calls: string[][] = []
    const gitCalls: string[][] = []
    const stateDirectory = await tempState()
    const repo = join(stateDirectory, 'project')
    const requestedDirectory = join(repo, 'packages', 'app')
    await mkdir(requestedDirectory, { recursive: true })
    await writeFile(join(repo, 'README.md'), 'retry fixture\n')
    await writeFile(join(requestedDirectory, '.keep'), 'fixture\n')
    execFileSync('git', ['init', repo], { encoding: 'utf8' })
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Handoff Retry Test'])
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'handoff-retry@example.invalid'])
    execFileSync('git', ['-C', repo, 'add', '.'])
    execFileSync('git', ['-C', repo, '-c', 'commit.gpgsign=false', 'commit', '-m', 'fixture'])
    let removeAttempts = 0
    let paneReads = 0
    const git = (program: string, args: string[]): string => {
      gitCalls.push(args)
      if (args.includes('remove') && ++removeAttempts === 1) throw new Error('simulated git removal failure')
      return execFileSync(program, args, { encoding: 'utf8' })
    }
    const run: HerdrRun = (_program, args) => {
      calls.push(args)
      if (args.includes('workspace') && args.includes('create')) {
        return JSON.stringify({ result: { root_pane: { pane_id: 'pane-retry' }, workspace_id: 'workspace-retry' } })
      }
      if (args.includes('pane') && args.includes('list')) return JSON.stringify({ result: { panes: [{ pane_id: 'pane-retry' }] } })
      if (args.includes('pane') && args.includes('read')) {
        paneReads += 1
        return paneReads === 1
          ? 'Signing in with the browser...\nclick this link to log in\n'
          : '• Done reading the brief\n› Ask Codex to do anything\n'
      }
      return listsOnly(args, 'workspace-retry', 'h-abc123')
    }
    const port = handoffHarness(await configForTest(), 'codex', run, git, stateDirectory)
    const ports = {
      harness: port,
      reportBack: { resolver: { resolve: () => null }, deliver: async () => undefined },
    }
    const recordPath = join(stateDirectory, 'handoff.json')
    const request = {
      id: 'h-abc123', harness: 'codex', repo: requestedDirectory, ask: 'Build', stops: [], model: '',
      integrationLane: 'codex-private',
    }
    try {
      const first = await startHandoff({
        ...request, recordPath, returnAddress: { role: 'chat', instance: 'night-instance' },
        model: { requested: null, resolved: null, resolution: 'unresolved' },
        pool: integrationLanePool('codex-private', null),
      }, ports)
      expect(first.record.handoff.failure?.reason).toContain('sign-in screen')
      expect(first.record.handoff.failure?.reason).toContain('worktree cleanup failed: simulated git removal failure')
      expect(calls.filter((args) => args.includes('workspace') && args.includes('close'))).toHaveLength(1)
      const expectedWorktree = await handoffWorktreePath(stateDirectory, 'night-instance', requestedDirectory, request.id, git)
      await access(expectedWorktree)

      const retried = await retryHandoff(recordPath, ports)
      expect(retried).toMatchObject({ state: 'working', handoff: { readiness: 'verified', failure: null } })
      expect(removeAttempts).toBe(2)
      expect(calls.filter((args) => args.includes('workspace') && args.includes('close'))).toHaveLength(1)
      expect(calls.filter((args) => args.includes('workspace') && args.includes('create'))[1])
        .toEqual(expect.arrayContaining(['--cwd', join(expectedWorktree, 'packages', 'app')]))
      await access(expectedWorktree)
    } finally { await rm(stateDirectory, { recursive: true, force: true }) }
  })
})

describe('handoff root pane cleanup', () => {
  it('closes a created workspace when Herdr omits its root pane', async () => {
    const calls: string[][] = []
    const gitCalls: string[][] = []
    const stateDirectory = await tempState()
    const run: HerdrRun = (_program, args) => {
      calls.push(args)
      if (args.includes('workspace') && args.includes('create')) {
        return JSON.stringify({ result: { workspace_id: 'workspace-41' } })
      }
      return '{}'
    }
    const port = handoffHarness(await configForTest(), 'codex', run, fakeGit(gitCalls), stateDirectory)
    try {
      await expect(port.start({
        id: 'h-abc123', harness: 'codex', repo: TEST_REPO, ask: 'Build', stops: [], model: '',
        integrationLane: 'codex-private',
      })).rejects.toThrow('did not return a root pane')
      expect(calls.at(-1)).toEqual(['--session', 'night-instance', 'workspace', 'close', 'workspace-41'])
      expect(gitCalls.at(-1)).toEqual(['-C', TEST_REPO, 'worktree', 'remove', '--force', expect.any(String)])
    } finally { await rm(stateDirectory, { recursive: true, force: true }) }
  })
})

describe('handoff runtime safety checks', () => {
  it('does not send Ctrl-C to an idle agent', async () => {
    const calls: string[][] = []
    const run: HerdrRun = (_program, args) => {
      calls.push(args)
      return JSON.stringify({ result: { agent: { agent_status: 'idle' } } })
    }
    const port = handoffHarness(await configForTest(), 'codex', run)

    await port.stop('h-abc123', 'review')
    expect(calls).toEqual([['--session', 'night-instance', 'agent', 'get', 'h-abc123']])
  })
})

describe('unrecorded handoff readiness', () => {
  it('records a stable unknown nonempty Cursor screen as unverified and starts the ask', async () => {
    const calls: string[][] = []
    const gitCalls: string[][] = []
    const stateDirectory = await tempState()
    let paneReads = 0
    const run: HerdrRun = (_program, args) => {
      calls.push(args)
      if (args.includes('workspace') && args.includes('create')) {
        return JSON.stringify({ result: { root_pane: { pane_id: 'pane-cursor' }, workspace_id: 'workspace-cursor' } })
      }
      if (args.includes('pane') && args.includes('list')) return JSON.stringify({ result: { panes: [{ pane_id: 'pane-cursor' }] } })
      if (args.includes('pane') && args.includes('read')) {
        paneReads += 1
        return 'Cursor workspace loading extension state\n'
      }
      return '{}'
    }
    const port = handoffHarness(await configForTest(), 'cursor', run, fakeGit(gitCalls), stateDirectory)
    try {
      const started = await port.start({
        id: 'h-abc123', harness: 'cursor', repo: TEST_REPO, ask: 'Build', stops: [], model: '',
        integrationLane: 'cursor-private',
      })
      expect(started).toEqual({ sessionId: 'h-abc123', readiness: 'unverified' })
      expect(paneReads).toBe(2)
      expect(calls.some((args) => args.includes('prompt') && args.some((arg) => arg.startsWith('Build\n\n')))).toBe(true)
      expect(calls.some((args) => args.includes('workspace') && args.includes('close'))).toBe(false)
      expect(gitCalls).toHaveLength(2)
    } finally { await rm(stateDirectory, { recursive: true, force: true }) }
  })
})

describe('unrecorded handoff readiness deadline', () => {
  it('blocks an unrecorded harness that stays empty until the readiness deadline', async () => {
    const calls: string[][] = []
    const gitCalls: string[][] = []
    const stateDirectory = await tempState()
    let paneReads = 0
    const run: HerdrRun = (_program, args) => {
      calls.push(args)
      if (args.includes('workspace') && args.includes('create')) {
        return JSON.stringify({ result: { root_pane: { pane_id: 'pane-cursor' }, workspace_id: 'workspace-cursor' } })
      }
      if (args.includes('pane') && args.includes('list')) return JSON.stringify({ result: { panes: [{ pane_id: 'pane-cursor' }] } })
      if (args.includes('pane') && args.includes('read')) {
        paneReads += 1
        return ''
      }
      return listsOnly(args, 'workspace-cursor', 'h-abc123')
    }
    const port = handoffHarness(await configForTest(), 'cursor', run, fakeGit(gitCalls), stateDirectory)
    try {
      const started = await port.start({
        id: 'h-abc123', harness: 'cursor', repo: TEST_REPO, ask: 'Build', stops: [], model: '',
        integrationLane: 'cursor-private',
      })
      expect(started).toMatchObject({
        sessionId: 'h-abc123', readiness: 'blocked',
        detail: 'cursor handoff pane remained empty for 3000 ms; ask was not sent',
      })
      expect(paneReads).toBeGreaterThanOrEqual(10)
      expect(calls.some((args) => args.includes('prompt') && args.some((arg) => arg.startsWith('Build\n\n')))).toBe(false)
      expect(calls.at(-1)).toEqual(['--session', 'night-instance', 'workspace', 'close', 'workspace-cursor'])
      expect(gitCalls.at(-1)).toEqual(['-C', TEST_REPO, 'worktree', 'remove', '--force', expect.any(String)])
    } finally { await rm(stateDirectory, { recursive: true, force: true }) }
  })
})

describe('known sign-in readiness check', () => {
  it('blocks the known logged-out Cursor screen, withholds the ask and closes its workspace', async () => {
    const calls: string[][] = []
    const gitCalls: string[][] = []
    const stateDirectory = await tempState()
    let paneReads = 0
    const run: HerdrRun = (_program, args) => {
      calls.push(args)
      if (args.includes('workspace') && args.includes('create')) {
        return JSON.stringify({ result: { root_pane: { pane_id: 'pane-cursor' }, workspace_id: 'workspace-cursor' } })
      }
      if (args.includes('pane') && args.includes('list')) return JSON.stringify({ result: { panes: [{ pane_id: 'pane-cursor' }] } })
      if (args.includes('pane') && args.includes('read')) {
        paneReads += 1
        return paneReads === 1 ? '' : [
          'Tip: You can start the Cursor CLI with `agent` (same as `cursor-agent`).',
          'Signing in with the browser...',
          "If your browser didn't open, click this link to log in:",
          '[login challenge redacted]',
        ].join('\n')
      }
      return listsOnly(args, 'workspace-cursor', 'h-abc123')
    }
    const port = handoffHarness(await configForTest(), 'cursor', run, fakeGit(gitCalls), stateDirectory)
    try {
      const started = await port.start({
        id: 'h-abc123', harness: 'cursor', repo: TEST_REPO, ask: 'Build', stops: [], model: '',
        integrationLane: 'cursor-private',
      })
      expect(started).toEqual(expect.objectContaining({ sessionId: 'h-abc123', readiness: 'blocked' }))
      expect(paneReads).toBeGreaterThanOrEqual(2)
      expect(calls.some((args) => args.includes('prompt') && args.some((arg) => arg.startsWith('Build\n\n')))).toBe(false)
      expect(calls.at(-1)).toEqual(['--session', 'night-instance', 'workspace', 'close', 'workspace-cursor'])
      expect(gitCalls.at(-1)).toEqual(['-C', TEST_REPO, 'worktree', 'remove', '--force', expect.any(String)])
    } finally { await rm(stateDirectory, { recursive: true, force: true }) }
  })
})

describe('blocked agent stop check', () => {
  it('refuses to record a blocked agent as having reached a stop', async () => {
    const calls: string[][] = []
    const run: HerdrRun = (_program, args) => {
      calls.push(args)
      return JSON.stringify({ result: { agent: { agent_status: 'blocked' } } })
    }
    const port = handoffHarness(await configForTest(), 'codex', run)

    await expect(port.stop('h-abc123', 'review')).rejects.toThrow('Herdr reports the agent is blocked')
    expect(calls).toEqual([['--session', 'night-instance', 'agent', 'get', 'h-abc123']])
  })
})
