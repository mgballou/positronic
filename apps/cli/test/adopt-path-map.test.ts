import { execFile } from 'node:child_process'
import { chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { afterEach, describe, expect, it } from 'vitest'

import { chosenAgentAt } from '../../daemon/src/dispatch.js'
import { taskFrom } from '../../daemon/src/inputs.js'
import { EMPTY_RUN_STATE } from '../../../packages/deciding/src/index.js'
import { seedFor } from '../../daemon/src/continuation.js'
import { readConfig } from '../src/install-config.js'
import { parseLegacyPathMap, mapLegacyConfig } from '../src/legacy-config.js'

const fixture = fileURLToPath(new URL('./fixtures/adopt-legacy', import.meta.url))
const cli = fileURLToPath(new URL('../src/bin.ts', import.meta.url))
const tsx = fileURLToPath(new URL('../../../node_modules/tsx/dist/cli.mjs', import.meta.url))
const exec = promisify(execFile)
const boxes: string[] = []
/** Legacy path fields the generated config has no place for; a map must exclude each by name. */
const NO_DESTINATION = [
  'recall.memex.claude', 'recall.memex.modelCache', 'agent.env.CODEX_HOME', 'workspaceLock.dir',
  'helper.runner.envFile', 'helper.runner.settings', 'tuning.transcriptRoot', 'sources[0].path',
]

const fakeHerdr = `#!/bin/sh
printf '%s\\n' "$*" >> "$POSITRONIC_FAKE_HERDR_ROOT/calls.txt"
case "$*" in
  *"workspace list"*) printf '%s' '{"result":{"workspaces":[]}}' ;;
  *"agent list"*) printf '%s' '{"result":{"agents":[]}}' ;;
  *"workspace create"*) printf '%s' '{"result":{"root_pane":{"pane_id":"fake:chat"}}}' ;;
  *"agent start"*) printf '%s' '{"result":{"started":true}}' ;;
  *) exit 1 ;;
esac
`

async function scratch(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'positronic-mig237-paths-'))
  boxes.push(root)
  return root
}

afterEach(async () => {
  for (const root of boxes.splice(0)) await rm(root, { recursive: true, force: true })
})

describe('legacy adoption path maps', () => {
  it('translates Windows, macOS and WSL roots through explicit mappings', async () => {
    const raw = JSON.parse(await readFile(join(fixture, 'assistant.config.json'), 'utf8')) as Record<string, unknown>
    const agent = { ...(raw['agent'] as object), repo: 'c:\\LEGACY\\Repo' } as Record<string, unknown>
    agent['env'] = { CODEX_HOME: 'C:\\Legacy\\codex', API_TOKEN: 'fixture-secret' }
    raw['agent'] = agent
    raw['channel'] = { repo: '/Users/fixture/channel' }
    raw['recall'] = { memex: { root: '/home/fixture/memex', claude: 'C:\\Legacy\\Claude', modelCache: '/Users/fixture/cache' } }
    raw['workspaceLock'] = { dir: '/home/fixture/locks' }
    raw['helper'] = { runner: { envFile: '/Users/fixture/helper.env', settings: 'C:\\Legacy\\helper-settings.json' } }
    raw['taskAgents'] = { default: { envFile: 'C:\\Legacy\\task.env' } }
    raw['tuning'] = { transcriptRoot: 'C:\\Legacy\\transcripts' }
    raw['sources'] = [{ kind: 'ledger', path: '/Users/fixture/ledger.jsonl' }]
    const pathMap = parseLegacyPathMap({
      roots: [
        { from: 'C:\\Legacy', to: '/mnt/c/positronic-fixture' },
        { from: '/Users/fixture', to: '/mnt/c/positronic-fixture/mac' },
        { from: '/home/fixture', to: '/mnt/c/positronic-fixture/wsl' },
      ],
      exclude: NO_DESTINATION,
    })

    const result = mapLegacyConfig(raw, '/tmp/positronic-instance', '/tmp/positronic-home', pathMap)

    expect(result.config.scope).toEqual({
      repos: ['/tmp/positronic-instance', '/mnt/c/positronic-fixture/Repo', '/mnt/c/positronic-fixture/mac/channel'],
      recall: '/mnt/c/positronic-fixture/wsl/memex',
      vault: '/tmp/positronic-instance/vault',
    })
    expect(result.config.taskAgents?.default).toMatchObject({ envFile: '/mnt/c/positronic-fixture/task.env' })
    expect(result.pathMappings).toEqual(expect.arrayContaining([
      { field: 'agent.repo', destination: '/mnt/c/positronic-fixture/Repo' },
      { field: 'channel.repo', destination: '/mnt/c/positronic-fixture/mac/channel' },
      { field: 'recall.memex.root', destination: '/mnt/c/positronic-fixture/wsl/memex' },
      { field: 'taskAgents.default.envFile', destination: '/mnt/c/positronic-fixture/task.env' },
      ...NO_DESTINATION.map(field => ({ field })),
    ]))
    expect(result.unmapped).toEqual(expect.arrayContaining(NO_DESTINATION))
    expect(result.unmapped).not.toContain('agent.repo')
  })

  it('refuses overlapping, stale, unmapped and invalid excluded roots', async () => {
    const raw = JSON.parse(await readFile(join(fixture, 'assistant.config.json'), 'utf8')) as Record<string, unknown>

    expect(() => mapLegacyConfig(raw, '/tmp/instance', '/tmp/home', parseLegacyPathMap({
      roots: [{ from: 'C:\\Legacy', to: '/mnt/c/legacy' }, { from: 'c:\\legacy\\Repo', to: '/mnt/c/repo' }], exclude: [],
    }))).toThrow('overlap')
    expect(() => mapLegacyConfig(raw, '/tmp/instance', '/tmp/home', parseLegacyPathMap({
      roots: [{ from: 'D:\\Unused', to: '/mnt/d/unused' }], exclude: ['agent.repo', 'channel.repo'],
    }))).toThrow('stale')
    expect(() => mapLegacyConfig(raw, '/tmp/instance', '/tmp/home', parseLegacyPathMap({
      roots: [{ from: '/unmatched', to: '/mnt/wsl/unmatched' }], exclude: [],
    }))).toThrow('agent.repo has no matching root')
    expect(() => parseLegacyPathMap({ roots: [{ from: 'C:\\Legacy', to: '' }], exclude: [] })).toThrow('absolute WSL2 path')
    expect(() => mapLegacyConfig(raw, '/tmp/instance', '/tmp/home', parseLegacyPathMap({
      roots: [{ from: '/neutral', to: '/mnt/wsl/neutral' }], exclude: ['agent.missing'],
    }))).toThrow('names no configured path field')
  })
})

describe('legacy adoption path-map CLI', () => {
  it('adopts through the CLI, then resolves mapped scope through doctor and a runner start', async () => {
    const root = await scratch()
    const instance = join(root, 'instance')
    const backup = join(root, 'backup')
    const home = join(root, 'home')
    const state = join(root, 'state')
    const fakeBin = join(root, 'bin')
    const herdrRoot = join(root, 'herdr')
    await Promise.all([home, state, fakeBin, herdrRoot].map(path => mkdir(path, { recursive: true })))
    await cp(fixture, instance, { recursive: true })

    const legacyPath = join(instance, 'assistant.config.json')
    const legacy = JSON.parse(await readFile(legacyPath, 'utf8')) as Record<string, unknown>
    legacy['agent'] = { ...(legacy['agent'] as object), repo: 'C:\\Fixture\\Repo' }
    legacy['channel'] = { repo: '/Users/fixture/client' }
    legacy['recall'] = { memex: { root: '/home/fixture/memex', claude: 'C:\\Fixture\\Claude', modelCache: '/Users/fixture/cache' } }
    legacy['taskAgents'] = { default: { envFile: 'C:\\Fixture\\task.env' } }
    await writeFile(legacyPath, `${JSON.stringify(legacy, null, 2)}\n`)
    await cp(instance, backup, { recursive: true })
    const pathMapFile = join(root, 'path-map.json')
    await writeFile(pathMapFile, JSON.stringify({ roots: [
      { from: 'C:\\Fixture', to: '/mnt/c/positronic-fixture' },
      { from: '/Users/fixture', to: '/mnt/c/positronic-fixture/mac' },
      { from: '/home/fixture', to: '/mnt/c/positronic-fixture/wsl' },
    ], exclude: ['recall.memex.claude', 'recall.memex.modelCache'] }))
    const herdrShim = join(fakeBin, 'herdr')
    await writeFile(herdrShim, fakeHerdr)
    await chmod(herdrShim, 0o755)
    const env = {
      ...process.env,
      HOME: home,
      PATH: `${fakeBin}:${process.env['PATH'] ?? ''}`,
      XDG_CONFIG_HOME: join(root, 'xdg-config'),
      XDG_CACHE_HOME: join(root, 'xdg-cache'),
      XDG_STATE_HOME: state,
      POSITRONIC_FAKE_HERDR_ROOT: herdrRoot,
    }

    const adopted = await exec(process.execPath, [tsx, cli, 'init', '--adopt', instance, '--backup', backup, '--path-map', pathMapFile], { env, timeout: 30_000 })
    expect(adopted.stdout).toContain('mapped assistant.config.json path: agent.repo -> /mnt/c/positronic-fixture/Repo')
    expect(adopted.stdout).toContain('mapped assistant.config.json path: recall.memex.root -> /mnt/c/positronic-fixture/wsl/memex')
    expect(adopted.stdout).not.toContain('C:\\Fixture')
    const generated = JSON.parse(await readFile(join(instance, 'positronic.config.json'), 'utf8')) as {
      scope: { repos: string[]; recall: string; vault: string }
      taskAgents?: { default?: { envFile?: string } }
    }
    expect(adopted.stdout).toContain('excluded assistant.config.json path: recall.memex.claude')
    expect(adopted.stdout).toContain('mapped assistant.config.json path: taskAgents.default.envFile -> /mnt/c/positronic-fixture/task.env')
    expect(generated.taskAgents?.default?.envFile).toBe('/mnt/c/positronic-fixture/task.env')
    expect(generated.scope).toEqual({
      repos: [instance, '/mnt/c/positronic-fixture/Repo', '/mnt/c/positronic-fixture/mac/client'],
      recall: '/mnt/c/positronic-fixture/wsl/memex',
      vault: join(instance, 'vault'),
    })

    const doctor = await exec(process.execPath, [tsx, cli, 'doctor', '--folder', instance], { env, timeout: 30_000 })
      .then(result => result.stdout, (error: { stdout?: string }) => error.stdout ?? '')
    expect(doctor).toContain('green config')
    expect(doctor).toContain('green scope')

    await exec(process.execPath, [tsx, cli, 'start', '--folder', instance], { env, timeout: 30_000 })
    const calls = await readFile(join(herdrRoot, 'calls.txt'), 'utf8')
    expect(calls).toContain('workspace create')
    expect(calls).toContain(`POSITRONIC_SCOPE=${JSON.stringify(generated.scope)}`)
    expect(calls).toContain('POSITRONIC_RECALL_ROOT=/mnt/c/positronic-fixture/wsl/memex')
    expect(calls).toContain('POSITRONIC_VAULT_ROOT=' + join(instance, 'vault'))
    expect(calls).toContain('agent start')

    // A task started from this config gets the mapped env file: the daemon's own seed and route choice.
    const config = await readConfig(instance)
    const seeded = EMPTY_RUN_STATE(seedFor(config))
    const row = taskFrom({ id: 'adopted-task', budget: 1, minutes: 1, lock: null, brief: 'A neutral task.' })
    expect(chosenAgentAt(row, seeded, 0).envFile).toBe('/mnt/c/positronic-fixture/task.env')
  }, 30_000)
})

it('refuses a Windows path that climbs outside its mapped source root', async () => {
  const raw = JSON.parse(await readFile(join(fixture, 'assistant.config.json'), 'utf8')) as Record<string, unknown>
  raw['agent'] = { ...(raw['agent'] as object), repo: 'C:\\Legacy\\..\\Outside' }
  const pathMap = parseLegacyPathMap({ roots: [{ from: 'C:\\Legacy', to: '/mnt/c/mapped' }], exclude: ['channel.repo'] })
  expect(() => mapLegacyConfig(raw, '/tmp/instance', '/tmp/home', pathMap)).toThrow('agent.repo has no matching root')
})

it('refuses an escaping Windows path through the adoption CLI before writing config', async () => {
  const root = await scratch()
  const instance = join(root, 'instance')
  const backup = join(root, 'backup')
  await cp(fixture, instance, { recursive: true })
  const configPath = join(instance, 'assistant.config.json')
  const raw = JSON.parse(await readFile(configPath, 'utf8')) as Record<string, unknown>
  raw['agent'] = { ...(raw['agent'] as object), repo: 'C:\\Legacy\\..\\Outside' }
  await writeFile(configPath, JSON.stringify(raw))
  await cp(instance, backup, { recursive: true })
  const mapping = join(root, 'path-map.json')
  await writeFile(mapping, JSON.stringify({ roots: [{ from: 'C:\\Legacy', to: '/mnt/c/mapped' }], exclude: ['channel.repo'] }))
  const result = await exec(process.execPath, [tsx, cli, 'init', '--adopt', instance, '--backup', backup, '--path-map', mapping], {
    timeout: 30_000,
    env: { ...process.env, HOME: join(root, 'home'), XDG_STATE_HOME: join(root, 'state') },
  }).then(value => ({ code: 0, stderr: value.stderr }), (error: { code: number; stderr: string }) => error)
  expect(result.code).toBe(1)
  expect(result.stderr).toContain('agent.repo has no matching root')
  await expect(readFile(join(instance, 'positronic.config.json'))).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(readFile(join(instance, '.positronic-version'))).rejects.toMatchObject({ code: 'ENOENT' })
})

describe('legacy path map: every translated field reaches the generated config or is excluded', () => {
  const roots = [{ from: 'C:\\Legacy', to: '/mnt/c/positronic-fixture' }, { from: '/Users/fixture', to: '/mnt/c/positronic-fixture/mac' }]
  const legacy = async (extra: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const raw = JSON.parse(await readFile(join(fixture, 'assistant.config.json'), 'utf8')) as Record<string, unknown>
    return {
      ...raw,
      agent: { ...(raw['agent'] as object), repo: 'C:\\Legacy\\Repo' },
      channel: { repo: '/Users/fixture/channel' },
      ...extra,
    }
  }
  const map = (exclude: string[] = []) => parseLegacyPathMap({ roots, exclude })
  const map_ = (raw: Record<string, unknown>, exclude: string[] = []) => mapLegacyConfig(raw, '/tmp/instance', '/tmp/home', map(exclude))

  it('writes the default task runner files into the generated config', async () => {
    const raw = await legacy({ taskAgents: { default: { envFile: 'C:\\Legacy\\task.env', settings: 'C:\\Legacy\\task-settings.json' } } })
    const result = map_(raw)

    expect(result.config.taskAgents?.default).toMatchObject({
      envFile: '/mnt/c/positronic-fixture/task.env', settings: '/mnt/c/positronic-fixture/task-settings.json',
    })
    expect(result.unmapped.filter(field => /envFile|settings/.test(field))).toEqual([])
  })

  it('refuses an absolute path field the generated config has no place for unless the map excludes it', async () => {
    const raw = await legacy({
      tuning: { transcriptRoot: 'C:\\Legacy\\transcripts' },
      helper: { runner: { envFile: '/Users/fixture/helper.env' } },
      workspaceLock: { dir: '/Users/fixture/locks' },
    })

    expect(() => map_(raw)).toThrow('has no destination in the generated config; fix: list it in exclude')
    expect(() => map_(raw, ['tuning.transcriptRoot', 'helper.runner.envFile'])).toThrow('workspaceLock.dir has no destination')

    const result = map_(raw, ['tuning.transcriptRoot', 'helper.runner.envFile', 'workspaceLock.dir'])
    expect(result.pathMappings).toContainEqual({ field: 'tuning.transcriptRoot' })
    expect(result.unmapped).toEqual(expect.arrayContaining(['tuning.transcriptRoot', 'helper.runner.envFile', 'workspaceLock.dir']))
  })

  it('does not report a relative path with no destination as translated', async () => {
    const raw = await legacy({ recall: { memex: { root: '/Users/fixture/memex', claude: 'relative/claude' } } })
    const result = map_(raw)

    expect(result.unmapped).toContain('recall.memex.claude')
    expect(result.pathMappings.map(entry => entry.field)).not.toContain('recall.memex.claude')
  })

  it.each([
    ['agent.repo', { agent: { name: 'Sample', model: 'opus-model', repo: 'relative/repo' } }],
    ['channel.repo', { channel: { repo: 'relative/channel' } }],
    ['recall.memex.root', { recall: { memex: { root: 'relative/memex' } } }],
    ['taskAgents.default.envFile', { taskAgents: { default: { envFile: 'relative/task.env' } } }],
  ])('refuses a relative %s under a map instead of generating a config without it', async (field, extra) => {
    const raw = await legacy({})
    const patched = { ...raw, ...extra, ...('agent' in extra ? { agent: { ...(raw['agent'] as object), ...extra.agent } } : {}) }

    expect(() => map_(patched)).toThrow(`path-map: ${field} is relative, but the generated config needs an absolute path`)
  })

  it('refuses a supplied map when the instance already has a Positronic config', async () => {
    const root = await scratch()
    const instance = join(root, 'instance')
    const backup = join(root, 'backup')
    await cp(fixture, instance, { recursive: true })
    await writeFile(join(instance, 'positronic.config.json'), `${JSON.stringify(mapLegacyConfig(await legacy({}), instance, join(root, 'home')).config, null, 2)}\n`)
    await cp(instance, backup, { recursive: true })
    const mapping = join(root, 'path-map.json')
    await writeFile(mapping, JSON.stringify({ roots, exclude: [] }))

    const result = await exec(process.execPath, [tsx, cli, 'init', '--adopt', instance, '--backup', backup, '--path-map', mapping], {
      timeout: 30_000, env: { ...process.env, HOME: join(root, 'home'), XDG_STATE_HOME: join(root, 'state') },
    }).then(value => ({ code: 0, stderr: value.stderr }), (error: { code: number; stderr: string }) => error)

    expect(result.code).toBe(1)
    expect(result.stderr).toContain('path-map: positronic.config.json already exists, so the map cannot apply')
    await expect(readFile(join(instance, '.positronic-version'))).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
