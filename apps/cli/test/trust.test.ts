import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { questions } from '../src/install-config.js'
import { folderTrust, firstCommit } from '../src/trust.js'

test('Codex trust is scoped and preserved; other harnesses get their one manual step', async () => {
  const root = await mkdtemp(join(tmpdir(), 'positronic-trust-'))
  try {
    const answers = ['nova', join(root, "instance with 'quote"), 'codex', 'claude,cursor,copilot,pi,opencode', '']
    const config = await questions(async () => answers.shift()!, root)
    const instructions = await folderTrust(config, root)
    expect(instructions).toHaveLength(3)
    for (const h of ['claude', 'cursor', 'copilot']) expect(instructions.some(line => line.startsWith(`${h}:`) && line.includes('accept trust'))).toBe(true)
    const file = join(root, '.codex', 'config.toml')
    await writeFile(file, `${await readFile(file, 'utf8')}\n[unrelated]\nvalue = true\n`)
    await folderTrust(config, root)
    const text = await readFile(file, 'utf8')
    expect(text.match(/trust_level/g)).toHaveLength(1)
    expect(text).toContain('[unrelated]\nvalue = true')
    expect(text).toContain(JSON.stringify(config.folder))
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('Codex trust follows an explicitly selected integration root', async () => {
  const root = await mkdtemp(join(tmpdir(), 'positronic-integration-trust-'))
  try {
    const answers = ['nova', join(root, 'instance'), 'codex', '', '']
    const config = await questions(async () => answers.shift()!, root)
    const codexRoot = join(root, 'accounts/codex')
    config.integrations = [{ name: 'account', harness: 'codex', modelFamilies: [], configRoots: { codex: codexRoot } }]
    config.chat.integration = 'account'
    await folderTrust(config, root)
    expect(await readFile(join(codexRoot, 'config.toml'), 'utf8')).toContain(JSON.stringify(config.folder))
    await expect(readFile(join(root, '.codex/config.toml'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('identity is checked and set locally before the first commit; missing identity cannot commit', async () => {
  const answers = ['nova', '/tmp/nova', 'codex', '', '']
  const config = await questions(async () => answers.shift()!, '/tmp/home')
  const calls: string[][] = []
  firstCommit(config, (_program, args) => { calls.push(args); return args.includes('user.email') ? 'person@example.com' : 'Person' })
  expect(calls.findIndex(args => args[0] === 'commit')).toBeGreaterThan(calls.findIndex(args => args.includes('person@example.com')))
  const rejected: string[][] = []
  expect(() => firstCommit(config, (_program, args) => { rejected.push(args); return '' })).toThrow('identity missing')
  expect(rejected.some(args => args.includes('commit'))).toBe(false)
})
