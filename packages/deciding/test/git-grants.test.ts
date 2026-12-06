/**
 * **A Codex or Copilot start is granted its own repo's git paths, and kept off
 * `.git/config`**.
 *
 * Codex's and Copilot's sandboxes keep `<cwd>/.git` read-only, so a row could
 * neither fetch nor commit. `gitPathsFor` in `packages/runtime` names the paths
 * git writes, never `config` or `hooks`, and these are the arguments and the
 * environment each start builds from them. The paths here are strings; the
 * real-repo tests live in `packages/runtime/test/git-paths.test.ts`.
 */

import { describe, expect, it } from 'vitest'

import { PromptConfig } from '../src/config.js'
import { HARNESS_ADAPTERS } from '../src/adapters/registry.js'
import { helperStartFor, standingStartFor } from '../src/helper.js'
import { fragmentsFor } from '../src/prompt.js'
import {
  argsFor,
  gitEnvFor,
  gitGrantArgsFor,
  grantsGitPaths,
  launchArgsFor,
} from '../src/task-agent.js'

const SETTINGS = "'branch.autoSetupMerge'='false' 'push.autoSetupRemote'='false'"
const PATHS = ['/work/repo/.git/objects', '/work/repo/.git/index']

describe('the git grant a task start carries', () => {
  it('grants the row repo git paths to the runners that sandbox them', () => {
    expect(argsFor('codex', { model: 'gpt-5.6-terra' }, '/tmp/agent-repo', undefined, PATHS)).toEqual([
      '--approve-for-me',
      '--add-dir',
      '/tmp/agent-repo/var',
      '--add-dir',
      '/work/repo/.git/objects',
      '--add-dir',
      '/work/repo/.git/index',
      '-m',
      'gpt-5.6-terra',
    ])
    expect(argsFor('codex', {}, undefined, undefined, ['/work/repo/.git/index'])).toEqual([
      '--approve-for-me',
      '--add-dir',
      '/work/repo/.git/index',
    ])
    expect(argsFor('copilot', {}, '/tmp/agent-repo', undefined, PATHS)).toEqual([
      '--allow-all-tools',
      '--add-dir=/tmp/agent-repo/var',
      '--add-dir=/work/repo/.git/objects',
      '--add-dir=/work/repo/.git/index',
    ])
  })

  it('adds no git grant when the working directory is not a repo', () => {
    expect(argsFor('codex', {}, '/tmp/agent-repo', undefined, [])).toEqual([
      '--approve-for-me',
      '--add-dir',
      '/tmp/agent-repo/var',
    ])
    expect(argsFor('codex', {})).toEqual(['--approve-for-me'])
  })

  it('ignores git paths for a runner with no sandbox grant to give', () => {
    for (const kind of ['claude', 'cursor', 'pi', 'opencode']) {
      expect(argsFor(kind, {}, undefined, undefined, PATHS)).toEqual(argsFor(kind, {}))
      expect(gitGrantArgsFor(kind, PATHS)).toEqual([])
      expect(grantsGitPaths(kind)).toBe(false)
    }
    expect(grantsGitPaths('codex')).toBe(true)
    expect(grantsGitPaths('copilot')).toBe(true)
  })

  it('reaches the adapter launch once, after the adapter base, for codex and copilot', async () => {
    for (const [kind, adapter] of [['codex', 'codex'], ['copilot', 'copilot']] as const) {
      let args: readonly string[] = []
      await HARNESS_ADAPTERS[adapter]({
        configRoot: '/tmp/config-root',
        launch: async (launch) => { args = launch.args; return { runner: 'work:pane-1' } },
      }).start({ name: 't', cwd: '/work/repo', model: 'm-1', args: launchArgsFor(kind, { model: 'm-1' }, '/agent', undefined, PATHS) })
      expect([...args].sort()).toEqual([...argsFor(kind, { model: 'm-1' }, '/agent', undefined, PATHS)].sort())
      for (const once of ['--approve-for-me', '--allow-all-tools', '-m', '--model=m-1', ...PATHS, ...PATHS.map((p) => `--add-dir=${p}`)])
        expect(args.filter((arg) => arg === once).length).toBeLessThanOrEqual(1)
    }
  })
})

describe('the git settings a granted start carries', () => {
  it('turns off tracking setup for codex and copilot when a git path is granted', () => {
    expect(gitEnvFor('codex', ['/work/repo/.git/index'])).toEqual({ GIT_CONFIG_PARAMETERS: SETTINGS })
    expect(gitEnvFor('copilot', ['/work/repo/.git/index'])).toEqual({ GIT_CONFIG_PARAMETERS: SETTINGS })
  })

  it('sets nothing with no grant, or for a runner that takes none', () => {
    expect(gitEnvFor('codex', [])).toBeUndefined()
    for (const kind of ['claude', 'cursor', 'pi', 'opencode'])
      expect(gitEnvFor(kind, ['/work/repo/.git/index'])).toBeUndefined()
  })

  it('adds to a GIT_CONFIG_PARAMETERS the login already set, and leaves GIT_CONFIG_COUNT alone', () => {
    expect(gitEnvFor('codex', ['/work/repo/.git/index'], { GIT_CONFIG_PARAMETERS: "'user.name'='someone'" })).toEqual({
      GIT_CONFIG_PARAMETERS: `'user.name'='someone' ${SETTINGS}`,
    })
    expect(gitEnvFor('codex', ['/work/repo/.git/index'], { GIT_CONFIG_PARAMETERS: '' })).toEqual({
      GIT_CONFIG_PARAMETERS: SETTINGS,
    })
    expect(
      Object.keys(gitEnvFor('codex', ['/work/repo/.git/index'], { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'a.b', GIT_CONFIG_VALUE_0: 'c' }) ?? {}),
    ).toEqual(['GIT_CONFIG_PARAMETERS'])
  })
})

describe('the git grant a helper and the standing session carry', () => {
  it('grants a Codex helper the git paths of the repo it starts in, with the settings', () => {
    const start = helperStartFor({ kind: 'codex' }, undefined, '/agent', ['/agent/.git/objects', '/agent/.git/index'])
    expect(start.args).toEqual([
      '--approve-for-me', '--add-dir', '/agent/var', '--add-dir', '/agent/.git/objects', '--add-dir', '/agent/.git/index',
    ])
    expect(start.env).toEqual({ GIT_CONFIG_PARAMETERS: SETTINGS })
  })

  it('grants a Codex helper nothing more when its directory is no repo, and a Claude helper nothing', () => {
    expect(helperStartFor({ kind: 'codex' }, undefined, '/agent', [])).toEqual({
      kind: 'codex', args: ['--approve-for-me', '--add-dir', '/agent/var'],
    })
    const claude = helperStartFor({}, undefined, '/agent', ['/agent/.git/objects'])
    expect(claude.args).toEqual(helperStartFor({}).args)
    expect(claude.env).toBeUndefined()
  })

  it('grants a Codex session the git paths it is given, with the settings after its login', () => {
    const codex = standingStartFor({ kind: 'codex', env: { CODEX_HOME: '/x' } }, '/repo', ['/repo/.git/objects', '/repo/.git/index'])
    expect(codex.args).toEqual([
      '--approve-for-me', '--add-dir', '/repo/var', '--add-dir', '/repo/.git/objects', '--add-dir', '/repo/.git/index',
    ])
    expect(codex.env).toEqual({ CODEX_HOME: '/x', GIT_CONFIG_PARAMETERS: SETTINGS })
  })

  it('grants a Codex session in no repo nothing, and a Claude session nothing either way', () => {
    expect(standingStartFor({ kind: 'codex' }, '/repo', [])).toEqual({
      kind: 'codex', args: ['--approve-for-me', '--add-dir', '/repo/var'],
    })
    expect(standingStartFor({}, '/repo', ['/repo/.git/index'])).toEqual({ kind: 'claude', args: [] })
  })
})

describe('the sandboxed-git block', () => {
  const GIT = 'Push with git push origin <branch>; a branch you make tracks nothing.'

  it('goes to a codex or copilot task brief, and not to any other runner', () => {
    const config = PromptConfig.parse({ preamble: '', skills: {}, fragments: { 'sandboxed-git': GIT } })
    expect(fragmentsFor(config, 'task-brief', { agentKind: 'codex' })).toEqual({ keys: ['sandboxed-git'], texts: [GIT] })
    expect(fragmentsFor(config, 'task-brief', { agentKind: 'copilot' }).keys).toEqual(['sandboxed-git'])
    for (const agentKind of ['claude', 'cursor', 'pi', 'opencode'])
      expect(fragmentsFor(config, 'task-brief', { agentKind }).keys).toEqual([])
  })

  it('is sent only when the config holds text for it', () => {
    const config = PromptConfig.parse({ preamble: '', skills: {}, fragments: { film: 'Encode films.' } })
    expect(fragmentsFor(config, 'task-brief', { agentKind: 'copilot' }).keys).toEqual([])
  })
})
