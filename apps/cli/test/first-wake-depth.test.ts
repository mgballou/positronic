import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { finishFirstWake, requestFirstWake } from '../src/first-wake.js'
import { mcpNames } from '../src/mcp-names.js'
import { skillFolders, writeSkills } from '../src/skills.js'
import { firstCommit, folderTrust } from '../src/trust.js'
import { questions, type InstallConfig } from '../src/install-config.js'

async function configFor(home: string, chat = 'codex', tasks = ''): Promise<InstallConfig> {
  const answers = ['depth', join(home, 'instance'), chat, tasks, '']
  return questions(async () => answers.shift()!, home)
}

test('first wake requests the configured agent with the scoped first-wake brief', async () => {
  const home = await mkdtemp(join(tmpdir(), 'positronic-first-wake-depth-'))
  try {
    const config = await configFor(home)
    config.session = 'named-herdr-session'
    let invocation: { program: string; args: string[] } | undefined
    requestFirstWake(config, (program, args) => {
      invocation = { program, args }
      return ''
    })

    expect(invocation?.program).toBe('herdr')
    expect(config.session).not.toBe(config.name)
    expect(invocation?.args.slice(0, 6)).toEqual(['--session', config.session, 'agent', 'prompt', config.name, expect.any(String)])
    expect(invocation?.args[5]).toContain('Ask only what the person knows')
    expect(invocation?.args[5]).toContain(`run '<path to the intended release binary>' first-wake --folder '${config.folder}' as your last step`)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('finishing first wake runs the scoped suite before recording its folder', async () => {
  const home = await mkdtemp(join(tmpdir(), 'positronic-first-wake-depth-'))
  try {
    const config = await configFor(home)
    await mkdir(config.folder, { recursive: true })
    let invocation: { program: string; args: string[]; cwd: string | undefined; env: Readonly<Record<string, string | undefined>> | undefined } | undefined
    const stateHome = join(home, 'xdg-state')
    const output = await finishFirstWake(config, home, (program, args, cwd, env) => {
      invocation = { program, args, cwd, env }
      return 'TAP version 13\n1..0\n# fail 0\n'
    }, { XDG_STATE_HOME: stateHome })

    expect(output).toContain('# fail 0')
    expect(invocation?.program).toBe(process.execPath)
    expect(invocation?.args).toEqual(['--test', '--test-reporter=tap'])
    expect(invocation?.cwd).toBe(config.folder)
    expect(invocation?.env).toMatchObject({
      POSITRONIC_SCOPE: JSON.stringify(config.scope),
      POSITRONIC_RECALL_ROOT: config.scope.recall,
      POSITRONIC_VAULT_ROOT: config.scope.vault,
    })
    expect(JSON.parse(await readFile(join(stateHome, 'positronic/depth/first-wake.json'), 'utf8'))).toEqual({ complete: true, folder: config.folder })
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('a failed first-wake suite leaves no completion marker', async () => {
  const home = await mkdtemp(join(tmpdir(), 'positronic-first-wake-depth-'))
  try {
    const config = await configFor(home)
    await mkdir(config.folder, { recursive: true })
    const stateHome = join(home, 'xdg-state')
    await expect(finishFirstWake(config, home, () => { throw new Error('suite failed') }, { XDG_STATE_HOME: stateHome })).rejects.toThrow('suite failed')
    await expect(readFile(join(stateHome, 'positronic/depth/first-wake.json'))).rejects.toMatchObject({ code: 'ENOENT' })
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('skill folders resolve duplicates and apply every machine skip path', async () => {
  const home = await mkdtemp(join(tmpdir(), 'positronic-skills-depth-'))
  try {
    const config = await configFor(home)
    const claudeRoot = join(home, '.claude')
    const customRoot = join(home, 'custom-claude')
    const machineFile = join(home, '.local/state/positronic/machine/machine.json')
    await mkdir(join(home, '.local/state/positronic/machine'), { recursive: true })
    await writeFile(machineFile, JSON.stringify({
      claudeRoots: [claudeRoot, customRoot],
      skipSkillFolders: [join(home, 'unused/../custom-claude/skills'), join(config.roots.codex, 'skills')],
    }))
    const folders = await skillFolders(config, home, { CLAUDE_CONFIG_DIR: claudeRoot })

    expect(folders).toContain(join(home, '.agents/skills'))
    expect(folders).toContain(join(home, '.pi/agent/skills'))
    expect(folders).not.toContain(join(customRoot, 'skills'))
    expect(folders).not.toContain(join(config.roots.codex, 'skills'))
    expect(folders.filter(folder => folder === join(claudeRoot, 'skills'))).toHaveLength(1)
    expect(new Set(folders).size).toBe(folders.length)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('writing skills substitutes every instance placeholder and reports a missing packaged skill', async () => {
  const home = await mkdtemp(join(tmpdir(), 'positronic-skills-depth-'))
  try {
    const config = await configFor(home)
    const packaged = join(home, 'release')
    const template = 'Name @NAME@ session @SESSION@ folder @FOLDER@ repeats @NAME@'
    await mkdir(join(packaged, 'skills/asking-instance'), { recursive: true })
    await writeFile(join(packaged, 'skills/asking-instance/SKILL.md'), template)
    await mkdir(join(packaged, 'skills/roles-instance'), { recursive: true })
    await writeFile(join(packaged, 'skills/roles-instance/SKILL.md'), template)
    const written = await writeSkills(config, home, {}, packaged)
    const installed = await readFile(join(written[0]!, 'asking-depth/SKILL.md'), 'utf8')

    expect(installed).toBe(`Name ${config.name} session ${config.session} folder ${config.folder} repeats ${config.name}`)
    await expect(writeSkills(config, home, {}, join(home, 'missing-release'))).rejects.toThrow('Release asking skill missing; fix: reinstall the release package')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('Codex trust adds a missing key inside the existing folder table and deduplicates harnesses', async () => {
  const home = await mkdtemp(join(tmpdir(), 'positronic-trust-depth-'))
  try {
    const config = await configFor(home, 'codex', 'codex,claude,claude')
    await mkdir(join(home, '.codex'), { recursive: true })
    const path = join(home, '.codex', 'config.toml')
    await writeFile(path, `[unrelated]\nvalue = true\n[projects.${JSON.stringify(config.folder)}]\nnote = "kept"\n[after]\nvalue = 2\n`)

    const instructions = await folderTrust(config, home)
    const text = await readFile(path, 'utf8')
    const folderTable = text.slice(text.indexOf(`[projects.${JSON.stringify(config.folder)}]`), text.indexOf('\n[after]'))

    expect(folderTable).toContain('note = "kept"')
    expect(folderTable).toContain('trust_level = "trusted"')
    expect(text.match(/trust_level\s*=/g)).toHaveLength(1)
    expect(text).toContain('[after]\nvalue = 2')
    expect(instructions).toHaveLength(1)
    expect(instructions[0]).toMatch(/^claude: run once and accept trust/)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('Codex trust upgrades an existing non-trusted value without touching the next table', async () => {
  const home = await mkdtemp(join(tmpdir(), 'positronic-trust-depth-'))
  try {
    const config = await configFor(home)
    await mkdir(join(home, '.codex'), { recursive: true })
    const path = join(home, '.codex', 'config.toml')
    await writeFile(path, `[projects.${JSON.stringify(config.folder)}]\ntrust_level = "untrusted"\n[after]\ntrust_level = "other"\n`)

    await folderTrust(config, home)
    const text = await readFile(path, 'utf8')

    expect(text).toContain(`[projects.${JSON.stringify(config.folder)}]\ntrust_level = "trusted"\n[after]`)
    expect(text).toContain('[after]\ntrust_level = "other"')
    expect(text.match(/trust_level\s*=/g)).toHaveLength(2)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('first commit refuses one missing identity before initializing or staging', async () => {
  const config = await configFor('/tmp/first-commit-depth')
  const calls: string[][] = []

  expect(() => firstCommit(config, (_program, args) => {
    calls.push(args)
    return args[1] === 'user.name' ? 'Person' : ''
  })).toThrow('Git identity missing; fix: set git user.name and user.email before init')
  expect(calls).toEqual([['config', 'user.name'], ['config', 'user.email']])
})

test('MCP JSONC parsing preserves escaped strings and prefers mcpServers over mcp', () => {
  const json = JSON.stringify({
    mcpServers: { primary: { note: 'an escaped " quote and // text' } },
    mcp: { fallback: {} },
  })
  const jsonc = `// leading comment\n${json.slice(0, -1)},}`

  expect(mcpNames(jsonc, 'settings.jsonc')).toEqual(['primary'])
  expect(mcpNames('{"mcpServers":null,"mcp":{"fallback":{}}}', 'settings.json')).toEqual(['fallback'])
  expect(mcpNames('{}', 'settings.json')).toEqual([])
  expect(() => mcpNames('{"mcpServers":', 'settings.json')).toThrow(SyntaxError)
})

test('MCP TOML parsing accepts unquoted names and ignores unrelated sections', () => {
  const toml = `\n[other]\nvalue = true\n[mcp_servers.local-server]\ncommand = "run"\n[mcp_servers.local-server.env]\nTOKEN = "secret"\n  [mcp_servers.second_server]\ncommand = "run"\n`

  expect(mcpNames(toml, 'config.toml')).toEqual(['local-server', 'second_server'])
  expect(mcpNames('', 'config.toml')).toEqual([])
})
