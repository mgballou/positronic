/**
 * **A daemon task start grants a Codex or Copilot row its own repo's git
 * paths, and the settings that keep it off `.git/config`**.
 *
 * Real git in a scratch HOME names the paths (`gitPathsFor`); the adapter's
 * launch is recorded instead of run, so no harness or Herdr starts.
 */

import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { EMPTY_RUN_STATE } from '../../../packages/deciding/src/event.js'
import { absPath, costPerPoint, dollars, instant, mins, percent, taskId, zone } from '../../../packages/deciding/src/index.js'
import type { RunSeed, Task } from '../../../packages/deciding/src/index.js'
import type { ChosenAgent } from '../../../packages/deciding/src/task-agent.js'
import type { HarnessLaunch } from '../../../packages/deciding/src/adapters/harness.js'
import { claudeCodeAdapter } from '../../../packages/deciding/src/adapters/claude-code.js'
import { codexAdapter } from '../../../packages/deciding/src/adapters/codex.js'
import { copilotAdapter } from '../../../packages/deciding/src/adapters/copilot.js'
import { CHECKOUT_GIT_NAMES, SHARED_GIT_NAMES } from '../../../packages/runtime/src/git-paths.js'
import { startAndObserveTask } from '../src/supervise.js'

const SETTINGS = "'branch.autoSetupMerge'='false' 'push.autoSetupRemote'='false'"
const seed: RunSeed = {
  zone: zone('America/New_York'), rate: costPerPoint(0.39), ceiling: percent(85), deadline: null,
  concurrency: 1, idleSpan: mins(20), refill: false, recapWait: mins(10),
}

let base: string

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'daemon-git-grants-')))
  await mkdir(join(base, 'home'))
  vi.stubEnv('HOME', join(base, 'home'))
  vi.stubEnv('XDG_CONFIG_HOME', join(base, 'home', '.config'))
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1')
  vi.stubEnv('GIT_CONFIG_GLOBAL', join(base, 'home', 'gitconfig'))
})

afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(base, { recursive: true, force: true })
})

async function ownRepo(): Promise<string> {
  const dir = join(base, 'own')
  await mkdir(dir)
  execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore' })
  return dir
}

const taskIn = (cwd: string): Task => ({
  id: taskId('git-grant-task'), budget: dollars(5), minutes: mins(20), lock: null,
  brief: 'Commit in your own repo.', cwd: absPath(cwd), agent: { kind: 'codex', model: 'gpt-5.6-terra' },
})

const grantsUnder = (gitDir: string): string[] =>
  [...SHARED_GIT_NAMES, ...CHECKOUT_GIT_NAMES]
    .filter((name, at, all) => all.indexOf(name) === at)
    .map((name) => `${gitDir}/${name}`)

async function launched(
  cwd: string,
  chosen: ChosenAgent,
  gitPaths?: (cwd: string) => Promise<readonly string[]>,
): Promise<HarnessLaunch> {
  const launches: HarnessLaunch[] = []
  const launch = async (request: HarnessLaunch) => { launches.push(request); return { runner: 'work:pane-1' } }
  const options = { configRoot: join(base, 'config-root'), launch }
  const adapter = chosen.kind === 'copilot' ? copilotAdapter(options)
    : chosen.kind === 'claude' ? claudeCodeAdapter(options) : codexAdapter(options)
  await startAndObserveTask({
    task: taskIn(cwd), state: EMPTY_RUN_STATE(seed), chosen, adapter, now: instant(1_799_999_000_000),
    agentRepo: '/agent-repo',
    ...(gitPaths === undefined ? {} : { gitPaths }),
    append: async () => undefined, sendPrompt: async () => undefined, observePane: async () => ({ kind: 'closed' }),
  })
  const [first] = launches
  if (first === undefined) throw new Error('the task never launched')
  return first
}

it('grants a Codex row the git paths of its own repo, not the agent repo, with the git settings', async () => {
  const own = await ownRepo()
  const { args, env } = await launched(own, { kind: 'codex', model: 'gpt-5.6-terra', env: { CODEX_LOGIN: 'mine' } })

  expect(args).toEqual([
    '--approve-for-me', '-m', 'gpt-5.6-terra',
    '--add-dir', '/agent-repo/var',
    ...grantsUnder('.git').flatMap((path) => ['--add-dir', path]),
  ])
  expect(args.some((arg) => arg.endsWith('/config') || arg.includes('/hooks'))).toBe(false)
  expect(env).toEqual({ CODEX_LOGIN: 'mine', GIT_CONFIG_PARAMETERS: SETTINGS, CODEX_HOME: join(base, 'config-root') })
})

it("writes a Codex row's grants relative to a cwd below the repo root, so the launch line stays under 1,023 bytes", async () => {
  const own = await ownRepo()
  const deep = join(own, 'game-dev', 'unity-lab', 'a-long-project-directory-name', 'and-one-more-level')
  await mkdir(deep, { recursive: true })
  const { args } = await launched(deep, { kind: 'codex', model: 'gpt-5.6-terra', effort: 'high' })

  expect(args).toContain('../../../../.git/objects')
  expect(args.filter((arg) => arg.startsWith('/') && arg.includes('/.git/'))).toEqual([])
  expect(['codex', ...args].join(' ').length).toBeLessThan(1023)
})

it('grants a Copilot row the same paths in its own spelling', async () => {
  const own = await ownRepo()
  const { args, env } = await launched(own, { kind: 'copilot', model: 'gpt-5' })

  expect(args).toEqual([
    '--allow-all-tools', '--model=gpt-5', '--add-dir=/agent-repo/var',
    ...grantsUnder(`${own}/.git`).map((path) => `--add-dir=${path}`),
  ])
  expect(env['GIT_CONFIG_PARAMETERS']).toBe(SETTINGS)
})

it('grants a Codex row in no repository the var directory alone, and sets no git config', async () => {
  const plain = join(base, 'plain')
  await mkdir(plain)
  const { args, env } = await launched(plain, { kind: 'codex', model: 'gpt-5.6-terra' })

  expect(args).toEqual(['--approve-for-me', '-m', 'gpt-5.6-terra', '--add-dir', '/agent-repo/var'])
  expect(env).toEqual({ CODEX_HOME: join(base, 'config-root') })
})

it('never asks git for a Claude row', async () => {
  const own = await ownRepo()
  const { args, env } = await launched(own, { kind: 'claude', model: 'claude-sonnet-5-5' }, async () => {
    throw new Error('a Claude row asked for git paths')
  })

  expect(args.join(' ')).not.toContain('--add-dir')
  expect(env['GIT_CONFIG_PARAMETERS']).toBeUndefined()
})

/**
 * **A sandboxed row's brief says how its branch is set up**. The
 * settings above make a branch track nothing, so the Codex and Copilot briefs
 * open with the `sandboxed-git` block; a Claude row, which is not sandboxed,
 * gets its brief unchanged.
 */
async function sentBrief(cwd: string, chosen: ChosenAgent): Promise<string> {
  const sent: string[] = []
  const launch = async () => ({ runner: 'work:pane-1' })
  const options = { configRoot: join(base, 'config-root'), launch }
  const adapter = chosen.kind === 'copilot' ? copilotAdapter(options)
    : chosen.kind === 'claude' ? claudeCodeAdapter(options) : codexAdapter(options)
  await startAndObserveTask({
    task: taskIn(cwd), state: EMPTY_RUN_STATE(seed), chosen, adapter, now: instant(1_799_999_000_000),
    agentRepo: '/agent-repo',
    append: async () => undefined, sendPrompt: async (_task, body) => { sent.push(body) }, observePane: async () => ({ kind: 'closed' }),
  })
  expect(sent).toHaveLength(1)
  return sent[0]!
}

it.each(['codex', 'copilot'] as const)('opens a %s row\'s brief with how its branch is set up, then the row\'s brief', async (kind) => {
  const brief = await sentBrief(await ownRepo(), { kind, model: kind === 'codex' ? 'gpt-5.6-terra' : 'gpt-5.5' })
  expect(brief).toMatch(/^Git in this sandbox: .*cannot write `\.git\/config`.*`git push origin <branch>`/)
  expect(brief.endsWith('\n\nCommit in your own repo.')).toBe(true)
})

it('sends a Claude row its brief with no sandbox block', async () => {
  expect(await sentBrief(await ownRepo(), { kind: 'claude', model: 'claude-sonnet-5-5' })).toBe('Commit in your own repo.')
})
