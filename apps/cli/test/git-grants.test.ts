/**
 * **A handoff and the chat agent on Codex or Copilot are granted their repo's
 * git paths, and the settings that keep them off `.git/config`**.
 *
 * Real git in a scratch HOME makes the repos and the handoff's linked
 * worktree; Herdr is a recorder, so no harness starts.
 */

import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'

import { CHECKOUT_GIT_NAMES, SHARED_GIT_NAMES } from '@positronic/runtime'
import type { HerdrRun } from '@positronic/runtime'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { startChat } from '../src/chat.js'
import { handoffHarness } from '../src/handoff-runtime.js'
import { questions, type InstallConfig } from '../src/install-config.js'

const SETTINGS = "'branch.autoSetupMerge'='false' 'push.autoSetupRemote'='false'"
let base: string

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'cli-git-grants-')))
  await mkdir(join(base, 'home'))
  await writeFile(join(base, 'home', '.claude.json'), JSON.stringify({ projects: {} }))
  vi.stubEnv('HOME', join(base, 'home'))
  vi.stubEnv('XDG_CONFIG_HOME', join(base, 'home', '.config'))
  vi.stubEnv('XDG_STATE_HOME', join(base, 'home', '.state'))
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1')
  vi.stubEnv('GIT_CONFIG_GLOBAL', join(base, 'home', 'gitconfig'))
})

afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(base, { recursive: true, force: true })
})

const git = (args: string[], cwd?: string): string => execFileSync('git', args, {
  ...(cwd === undefined ? {} : { cwd }), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
})

async function repoAt(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true })
  git(['init', '-q'], dir)
  git(['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'first'], dir)
  return dir
}

const SHARED = [...SHARED_GIT_NAMES]
const OWN = [...CHECKOUT_GIT_NAMES]

const configWith = async (harness: string): Promise<InstallConfig> => {
  const answers = ['nova', join(base, 'instance'), harness, '', '']
  return questions(async () => answers.shift() ?? '', join(base, 'home'))
}

describe('a handoff start', () => {
  const started = async (harness: string, gitPaths?: (cwd: string) => Promise<readonly string[]>) => {
    const repo = await repoAt(join(base, 'project'))
    const calls: string[][] = []
    let reads = 0
    const run: HerdrRun = (_program, args) => {
      calls.push(args)
      if (args.includes('workspace') && args.includes('create')) {
        return JSON.stringify({ result: { root_pane: { pane_id: 'pane-1' }, workspace: { workspace_id: 'workspace-1' } } })
      }
      if (args.includes('pane') && args.includes('list')) return JSON.stringify({ result: { panes: [{ pane_id: 'pane-1' }] } })
      if (args.includes('pane') && args.includes('read')) {
        reads += 1
        return reads === 1 ? '' : '• Done reading the brief\n› Ask Codex to do anything\n'
      }
      return '{}'
    }
    const port = handoffHarness(await configWith('claude'), harness, run, (program, args) => execFileSync(program, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }),
      join(base, 'state'), ...(gitPaths === undefined ? [] : [gitPaths]))
    await port.start({ id: 'h-abc123', harness, repo, ask: 'Build the ticket', stops: [], model: 'gpt-5.3-codex', integrationLane: 'none' })
    const create = calls.find((args) => args.includes('workspace') && args.includes('create')) ?? []
    const start = calls.find((args) => args.includes('agent') && args.includes('start')) ?? []
    const cwd = create[create.indexOf('--cwd') + 1] ?? ''
    return { repo, cwd, create, args: start.includes('--') ? start.slice(start.indexOf('--') + 1) : [] }
  }

  it("grants a Codex handoff its linked worktree's git paths, split between the main .git and its own", async () => {
    const { repo, cwd, create, args } = await started('codex')
    const common = join(repo, '.git')
    const own = join(common, 'worktrees', 'h-abc123')
    // Codex's grants are written relative to the worktree where that is shorter.
    const near = (path: string): string => relative(cwd, path).length < path.length ? relative(cwd, path) : path

    expect(args).toEqual([
      '--approve-for-me', '-m', 'gpt-5.3-codex',
      ...SHARED.map((name) => near(join(common, name))).flatMap((path) => ['--add-dir', path]),
      ...OWN.map((name) => near(join(own, name))).flatMap((path) => ['--add-dir', path]),
    ])
    expect(args).not.toContain(near(join(common, 'HEAD')))
    expect(args).not.toContain(near(join(common, 'index')))
    expect(args.some((arg) => arg.endsWith('/config') || arg.includes('/hooks'))).toBe(false)
    expect(create).toContain(`GIT_CONFIG_PARAMETERS=${SETTINGS}`)
  })

  it('never asks git for a Claude handoff, and sets no git config', async () => {
    const { create, args } = await started('claude', async () => { throw new Error('a Claude handoff asked for git paths') })

    expect(args.join(' ')).not.toContain('--add-dir')
    expect(create.join(' ')).not.toContain('GIT_CONFIG_PARAMETERS')
  })
})

describe('the chat agent start', () => {
  const chatCalls = async (harness: string, gitPaths?: (cwd: string) => Promise<readonly string[]>): Promise<string[][]> => {
    const config = await configWith(harness)
    const calls: string[][] = []
    await startChat(config, (_program, args) => {
      calls.push(args)
      if (args.includes('create')) return '{"result":{"root_pane":{"pane_id":"w1:p1"}}}'
      return '{"result":{"agents":[]}}'
    }, async () => {}, ...(gitPaths === undefined ? [] : [gitPaths]))
    return calls
  }

  it('grants a Codex chat its folder repo git paths, relative to the folder, and the git settings', async () => {
    await repoAt(join(base, 'instance'))
    const calls = await chatCalls('codex')

    expect(calls.at(-1)).toEqual([
      '--session', 'nova', 'agent', 'start', 'nova', '--kind', 'codex', '--pane', 'w1:p1', '--timeout', '15000',
      '--', '--approve-for-me', '-m', 'claude-opus-5-5', '-c', 'model_reasoning_effort="high"',
      ...[...SHARED, ...OWN].filter((name, at, all) => all.indexOf(name) === at).flatMap((name) => ['--add-dir', join('.git', name)]),
    ])
    expect(calls.find((args) => args.includes('create'))).toContain(`GIT_CONFIG_PARAMETERS=${SETTINGS}`)
  })

  it('grants a Copilot chat the same paths in its own spelling', async () => {
    const folder = await repoAt(join(base, 'instance'))
    const start = (await chatCalls('copilot')).at(-1) ?? []

    expect(start.slice(start.indexOf('--') + 1)).toContain(`--add-dir=${join(folder, '.git', 'objects')}`)
    expect(start.join(' ')).not.toMatch(/\/config\b|\/hooks/)
  })

  it('starts a Codex chat in a folder that is no repo as before', async () => {
    await mkdir(join(base, 'instance'))
    const calls = await chatCalls('codex')

    expect(calls.at(-1)).toEqual(['--session', 'nova', 'agent', 'start', 'nova', '--kind', 'codex', '--pane', 'w1:p1', '--timeout', '15000', '--', '--approve-for-me', '-m', 'claude-opus-5-5', '-c', 'model_reasoning_effort="high"'])
    expect(calls.find((args) => args.includes('create'))?.join(' ')).not.toContain('GIT_CONFIG_PARAMETERS')
  })

  it('never asks git for a Claude chat', async () => {
    await repoAt(join(base, 'instance'))
    const calls = await chatCalls('claude', async () => { throw new Error('a Claude chat asked for git paths') })

    expect(calls.at(-1)).toEqual(['--session', 'nova', 'agent', 'start', 'nova', '--kind', 'claude', '--pane', 'w1:p1', '--timeout', '15000', '--', '--model', 'claude-opus-5-5', '--effort', 'high'])
  })
})
