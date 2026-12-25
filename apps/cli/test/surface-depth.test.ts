import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import type { Command } from '../src/command.js'
import { capabilities, checkCapabilities, writeCapabilities } from '../src/capabilities.js'
import { validateConfig } from '../src/config-validation.js'
import { recall, collect, metadataScope, scopeEnvironment } from '../src/instance-scope.js'
import { claudeRoots, machineConfig } from '../src/machine.js'
import { laneWindow } from '../src/lane-window.js'
import { questions } from '../src/install-config.js'
import { installFixture } from './install-fixture.js'
import { upgrade } from '../src/upgrade.js'

async function configAt(home: string, folder: string) {
  const answers = ['depth', folder, 'codex', '', '']
  return questions(async () => answers.shift()!, home)
}

test('capabilities merges MCP and skill names, reports Pi and unsupported configs, and checks both generated files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'positronic-capabilities-depth-'))
  try {
    const home = join(root, 'home')
    const folder = join(root, 'instance')
    await mkdir(home)
    await mkdir(folder)
    const config = await configAt(home, folder)
    config.chat.harness = 'claude'
    config.tasks.harnesses = ['codex', 'opencode', 'pi']
    config.integrations = [{ name: 'zeta', harness: 'codex', modelFamilies: ['z', 'a'] }]
    await mkdir(config.roots.claude, { recursive: true })
    await mkdir(config.roots.codex, { recursive: true })
    await mkdir(join(folder, '.opencode'), { recursive: true })
    await mkdir(join(home, '.agents/skills/shared'), { recursive: true })
    await mkdir(join(config.roots.claude, 'skills/shared'), { recursive: true })
    await writeFile(join(home, '.agents/skills/shared/SKILL.md'), 'shared skill')
    await writeFile(join(config.roots.claude, 'skills/shared/SKILL.md'), 'duplicate skill')
    await writeFile(join(config.roots.claude, '.claude.json'), JSON.stringify({ mcpServers: { local: {}, shared: {} } }))
    await writeFile(join(config.roots.codex, 'config.toml'), '[mcp_servers.shared]\ncommand="memex"\n[mcp_servers.beta]\n')
    await writeFile(join(folder, '.opencode/opencode.json'), '{ invalid')

    const page = await capabilities(config, home)
    const value = JSON.parse(page.json)
    expect(value.mcp).toMatchObject({
      claude: { names: ['local', 'shared'], status: 'read' },
      codex: { names: ['beta', 'shared'], status: 'read' },
      opencode: { names: [], status: 'not read: project config inaccessible or format unsupported' },
      pi: { names: [], status: 'not read: Pi uses extension-defined MCP' },
    })
    expect(value.skills).toEqual(['shared'])
    expect(value.integrations).toEqual([{ name: 'zeta', harness: 'codex', modelFamilies: ['a', 'z'] }])
    expect(page.markdown).toContain('MCP server names:')
    await expect(checkCapabilities(config, home, {})).rejects.toThrow('Capabilities are stale')
    await writeCapabilities(config, home)
    await expect(checkCapabilities(config, home, {})).resolves.toBeUndefined()
    await writeFile(join(folder, 'CAPABILITIES.json'), '{}\n')
    await expect(checkCapabilities(config, home, {})).rejects.toThrow('Capabilities are stale')
    await writeFile(join(folder, 'CAPABILITIES.json'), page.json)
    await writeFile(join(folder, 'CAPABILITIES.md'), `${page.markdown}stale`)
    await expect(checkCapabilities(config, home, {})).rejects.toThrow('Capabilities are stale')
    expect(await readFile(join(folder, 'CAPABILITIES.md'), 'utf8')).toBe(`${page.markdown}stale`)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('scope exports validate roots, carry optional runtime, and override caller scope values for collect', async () => {
  const home = '/tmp/depth-home'
  const folder = '/tmp/depth-instance'
  const config = await configAt(home, folder)
  config.runtime = '/opt/positronic/releases/0.1.0/bin/positronic.mjs'
  config.scope = { repos: ['/tmp/repos'], recall: '/tmp/index', vault: '/tmp/vault' }
  expect(scopeEnvironment(config)).toMatchObject({
    POSITRONIC_SCOPE: JSON.stringify(config.scope),
    POSITRONIC_INSTANCE: config.name,
    POSITRONIC_RECALL_ROOT: '/tmp/index',
    POSITRONIC_VAULT_ROOT: '/tmp/vault',
    POSITRONIC_RUNTIME: '/opt/positronic/releases/0.1.0/engine/runtime.mjs',
  })
  const scope = metadataScope(config, ['/tmp/additional'])
  expect(scope.metadata).toEqual([folder, ...Object.values(config.roots), '/tmp/additional'])
  expect(() => recall(config, 'search', () => 'unsafe')).toThrow('Recall is off; fix: set recall true and scope.recall explicitly')
  config.recall = true
  const run = vi.fn<Command>(() => '[]')
  expect(recall(config, 'two words', run)).toBe('recall returned nothing for: two words\n')
  expect(run.mock.calls[0]).toEqual(['memex', ['search', '--no-update-check', '--non-interactive', '--root', '/tmp/index', '--mode', 'hybrid', '--format', 'json', '--full', '--limit', '12', 'two words'], undefined, {
    FASTEMBED_CACHE_DIR: '/tmp/index/.fastembed_cache', HF_HOME: '/tmp/index/.fastembed_cache',
    PATH: process.env['PATH'], HOME: process.env['HOME'],
    XDG_CONFIG_HOME: process.env['XDG_CONFIG_HOME'], XDG_DATA_HOME: process.env['XDG_DATA_HOME'], XDG_STATE_HOME: process.env['XDG_STATE_HOME'],
  }])
  expect(run.mock.calls[1]?.[3]).toEqual(run.mock.calls[0]?.[3])
  let collectCall: unknown[] = []
  expect(collect(config, (...args) => { collectCall = args; return 'collected' }, { POSITRONIC_SCOPE: 'wrong', HOME: '/tmp/isolated' })).toBe('collected')
  expect(collectCall).toEqual([
    process.execPath, [join(folder, 'scripts/collect.mjs')], folder,
    { POSITRONIC_SCOPE: JSON.stringify(config.scope), HOME: '/tmp/isolated', POSITRONIC_INSTANCE: config.name, POSITRONIC_RECALL_ROOT: '/tmp/index', POSITRONIC_VAULT_ROOT: '/tmp/vault', POSITRONIC_RUNTIME: '/opt/positronic/releases/0.1.0/engine/runtime.mjs' },
  ])
  for (const key of ['repos', 'recall', 'vault'] as const) {
    const invalid = { ...config, scope: { ...config.scope, [key]: '' } }
    expect(() => scopeEnvironment(invalid)).toThrow(`scope.${key}`)
  }
  delete config.runtime
  expect(scopeEnvironment(config)).not.toHaveProperty('POSITRONIC_RUNTIME')
})

test('machine config uses an absolute XDG root and rejects malformed shapes and relative entries', async () => {
  const root = await mkdtemp(join(tmpdir(), 'positronic-machine-depth-'))
  try {
    const home = join(root, 'home')
    const xdg = join(root, 'xdg')
    await mkdir(home)
    expect(await machineConfig(home)).toEqual({ skipSkillFolders: [], claudeRoots: [] })
    const fallback = join(home, '.local/state/positronic/machine/machine.json')
    await mkdir(join(home, '.local/state/positronic/machine'), { recursive: true })
    await writeFile(fallback, JSON.stringify({ skipSkillFolders: ['/tmp/skip'] }))
    expect(await machineConfig(home, { XDG_STATE_HOME: 'relative' })).toEqual({ skipSkillFolders: ['/tmp/skip'], claudeRoots: [] })
    const xdgState = join(xdg, 'positronic/machine')
    await mkdir(xdgState, { recursive: true })
    await writeFile(join(xdgState, 'machine.json'), JSON.stringify({ claudeRoots: ['/tmp/claude'] }))
    expect(await machineConfig(home, { XDG_STATE_HOME: xdg })).toEqual({ skipSkillFolders: [], claudeRoots: ['/tmp/claude'] })
    for (const text of ['[]', 'null', '"text"', '{']) {
      await writeFile(join(xdgState, 'machine.json'), text)
      if (text === '{') await expect(machineConfig(home, { XDG_STATE_HOME: xdg })).rejects.toThrow(SyntaxError)
      else await expect(machineConfig(home, { XDG_STATE_HOME: xdg })).rejects.toThrow('machine.json must be an object')
    }
    for (const record of [{ skipSkillFolders: 'relative' }, { claudeRoots: ['relative'] }, { claudeRoots: [3] }]) {
      await writeFile(join(xdgState, 'machine.json'), JSON.stringify(record))
      const key = 'skipSkillFolders' in record ? 'skipSkillFolders' : 'claudeRoots'
      await expect(machineConfig(home, { XDG_STATE_HOME: xdg })).rejects.toThrow(`machine.${key} must list absolute paths`)
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('Claude roots combine discovered and explicit roots once while skipping invalid managed names', async () => {
  const root = await mkdtemp(join(tmpdir(), 'positronic-claude-roots-depth-'))
  try {
    const home = join(root, 'home')
    const xdg = join(root, 'xdg')
    const managed = join(home, '.config/positronic/team-1/claude')
    const xdgManaged = join(xdg, 'positronic/other/claude')
    await mkdir(join(home, '.claude-work'), { recursive: true })
    await mkdir(join(home, '.claude.BAD'))
    await mkdir(managed, { recursive: true })
    await mkdir(join(home, '.config/positronic/Invalid/claude'), { recursive: true })
    await mkdir(xdgManaged, { recursive: true })
    const explicit = join(root, 'explicit-claude')
    const roots = await claudeRoots(home, { skipSkillFolders: [], claudeRoots: [explicit, managed] }, { XDG_CONFIG_HOME: xdg, CLAUDE_CONFIG_DIR: explicit })
    expect(roots).toEqual([join(home, '.claude'), join(home, '.claude-work'), managed, xdgManaged, explicit])
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('lane windows return exact dates at starts, ends, and around midnight', () => {
  const night = { name: 'night', at: '23:00', until: '07:00', on: true }
  const disabled = { name: 'disabled', at: '01:00', on: false }
  const morning = { name: 'morning', at: '06:00', on: true }
  const atStart = laneWindow(night, [night, disabled, morning], new Date(2026, 9, 10, 23, 0))
  expect(atStart).toEqual({ start: new Date(2026, 9, 10, 23, 0), end: new Date(2026, 9, 11, 6, 0), run: true })
  const afterStart = laneWindow(night, [night, disabled, morning], new Date(2026, 9, 11, 0, 1))
  expect(afterStart.start).toEqual(new Date(2026, 9, 10, 23, 0))
  expect(afterStart.end).toEqual(new Date(2026, 9, 11, 6, 0))
  const laterUntil = laneWindow({ ...night, until: '08:00' }, [{ ...night, until: '08:00' }, morning], new Date(2026, 9, 11, 5, 59))
  expect(laterUntil.end).toEqual(new Date(2026, 9, 11, 6, 0))
  const earlierUntil = laneWindow(night, [night, { ...morning, at: '09:00' }], new Date(2026, 9, 11, 6, 59))
  expect(earlierUntil.end).toEqual(new Date(2026, 9, 11, 7, 0))
  expect(laneWindow(night, [night, morning], new Date(2026, 9, 11, 7, 0)).run).toBe(false)
})

test('config validation enforces field types, boundary values, and caller-readable errors', async () => {
  const config = await configAt('/tmp/home', '/tmp/instance')
  const invalidCases: Array<[unknown, string]> = [
    [null, 'Invalid config; fix: edit positronic.config.json'],
    [[], 'Invalid config; fix: edit positronic.config.json'],
    [{ ...config, name: 'A' }, 'Invalid name; fix: edit positronic.config.json'],
    [{ ...config, name: 'a'.repeat(25) }, 'Invalid name; fix: edit positronic.config.json'],
    [{ ...config, session: 'a'.repeat(33) }, 'Invalid session; fix: edit positronic.config.json'],
    [{ ...config, folder: '/tmp/has\nnewline' }, 'Invalid folder; fix: edit positronic.config.json'],
    [{ ...config, chat: { harness: 'unknown' } }, 'Unknown harness unknown'],
    [{ ...config, tasks: { harnesses: [] } }, 'Invalid tasks.harnesses; fix: edit positronic.config.json'],
    [{ ...config, tasks: { harnesses: ['unknown'] } }, 'Unknown harness unknown'],
    [{ ...config, roots: { ...config.roots, codex: 'relative' } }, 'Invalid roots; fix: edit positronic.config.json'],
    [{ ...config, recall: 'yes' }, 'Invalid recall; fix: edit positronic.config.json'],
    [{ ...config, seeds: { rate: 0, ceiling: 1 } }, 'Invalid seeds; fix: edit positronic.config.json'],
    [{ ...config, runtime: '/tmp/bad\npath' }, 'Invalid runtime; fix: edit positronic.config.json'],
    [{ ...config, lanes: [{ name: 'night', at: '23:00', until: '24:00', on: true }] }, 'Invalid lanes entry; fix: edit positronic.config.json'],
    [{ ...config, lanes: [{ name: 'night', at: '23:00', on: 1 }] }, 'Invalid lanes entry; fix: edit positronic.config.json'],
    [{ ...config, lanes: [{ name: 'same', at: '23:00', on: true }, { name: 'same', at: '06:00', on: false }] }, 'Invalid unique lane names and starts; fix: edit positronic.config.json'],
    [{ ...config, lanes: 'none' }, 'Invalid lanes; fix: edit positronic.config.json'],
    [{ ...config, integrations: 'codex' }, 'Invalid integrations; fix: edit positronic.config.json'],
    [{ ...config, integrations: [{ name: 'local', harness: 'codex', modelFamilies: ['has space'] }] }, 'Invalid integrations entry; fix: edit positronic.config.json'],
    [{ ...config, integrations: [{ name: 'local', harness: 'unknown', modelFamilies: [] }] }, 'Unknown harness unknown'],
  ]
  for (const [value, message] of invalidCases) expect(() => validateConfig(value)).toThrow(message)
  expect(validateConfig({ ...config, name: 'a'.repeat(23), session: 's'.repeat(32), seeds: { rate: Number.MIN_VALUE, ceiling: Number.MAX_VALUE }, runtime: undefined })).toMatchObject({ name: 'a'.repeat(23), session: 's'.repeat(32), seeds: { rate: Number.MIN_VALUE, ceiling: Number.MAX_VALUE } })
  expect(validateConfig({ ...config, lanes: [{ name: 'first', at: '00:00', until: '23:59', on: false }] })).toMatchObject({ lanes: [{ at: '00:00', until: '23:59' }] })
})

test('upgrade preview is read-only and apply installs nested missing files while preserving edits', async () => {
  const fixture = await installFixture()
  try {
    await (await import('../src/install.js')).init([], fixture.ask(), fixture.home, fixture.run, fixture.pkg, '24.0.0', {})
    const existing = join(fixture.folder, 'README.md')
    await writeFile(existing, 'local README')
    await writeFile(join(fixture.pkg, 'skeleton/README.md'), 'release README')
    await mkdir(join(fixture.pkg, 'skeleton/nested'), { recursive: true })
    await writeFile(join(fixture.pkg, 'skeleton/nested/new.md'), 'new nested file')
    const before = await readFile(existing, 'utf8')
    const preview = await upgrade(fixture.folder, fixture.home, {}, false, fixture.pkg, fixture.run)
    expect(preview.stdout).toContain('diff README.md')
    await expect(readFile(join(fixture.folder, 'nested/new.md'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(existing, 'utf8')).toBe(before)
    await upgrade(fixture.folder, fixture.home, {}, true, fixture.pkg, fixture.run)
    expect(await readFile(existing, 'utf8')).toBe('local README')
    expect(await readFile(join(fixture.folder, 'nested/new.md'), 'utf8')).toBe('new nested file')
  } finally { await fixture.close() }
})
