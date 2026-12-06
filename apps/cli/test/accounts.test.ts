import { spawnSync } from 'node:child_process'
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { writeCapabilities } from '../src/capabilities.js'
import { writeSkills } from '../src/skills.js'
import { readAccount } from '../src/accounts.js'
import { doctor } from '../src/doctor.js'
import { validateConfig } from '../src/config-validation.js'
import { questions, readConfig } from '../src/install-config.js'
import { init } from '../src/install.js'
import { installFixture } from './install-fixture.js'
import { accountFixtureRoot as fixtureRoot, accountLane as lane } from './account-lane-fixtures.js'

test('the doctor CLI rejects two lanes resolving to one account', async () => {
  const fixture = await installFixture()
  try {
    await init([], fixture.ask(), fixture.home, fixture.run, fixture.pkg, '24.0.0', {})
    const path = join(fixture.folder, 'positronic.config.json')
    const saved = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>
    const integrations = [
      lane('claude-personal', 'claude', 'personal', 'claude-a'),
      lane('claude-dayjob', 'claude', 'dayjob', 'claude-a-copy'),
    ]
    await writeFile(path, JSON.stringify({ ...saved, integrations: integrations.map(item => ({ modelFamilies: [], ...item })) }, null, 2))
    await writeCapabilities(await readConfig(fixture.folder), fixture.home, {})

    const result = spawnSync(process.execPath, ['--import', 'tsx', 'apps/cli/src/bin.ts', 'doctor', '--folder', fixture.folder], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        HOME: fixture.home,
        XDG_CONFIG_HOME: join(fixture.home, '.config'),
        XDG_STATE_HOME: join(fixture.home, '.local/state'),
      },
      encoding: 'utf8',
      timeout: 30_000,
    })
    expect(result.error).toBeUndefined()
    expect(result.status).toBe(1)
    expect(result.stdout).toContain('red accounts:')
    expect(result.stdout).toContain('claude-personal (personal) and claude-dayjob (dayjob)')
    expect(result.stdout).toContain('one claude account')
  } finally {
    await fixture.close()
  }
})

/** Install an instance, declare `integrations` in its config, and run doctor. */
async function doctorWith(integrations: ReturnType<typeof lane>[]) {
  const fixture = await installFixture()
  try {
    await init([], fixture.ask(), fixture.home, fixture.run, fixture.pkg, '24.0.0', {})
    const path = join(fixture.folder, 'positronic.config.json')
    const saved = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>
    const isolated: ReturnType<typeof lane>[] = []
    const rootsBySource = new Map<string, string>()
    for (const [index, integration] of integrations.entries()) {
      const configRoots = { ...integration.configRoots }
      for (const [harness, source] of Object.entries(integration.configRoots)) {
        let root = rootsBySource.get(source!)
        if (root === undefined) {
          root = join(fixture.home, `account-${index}-${harness}`)
          rootsBySource.set(source!, root)
          try { await cp(source!, root, { recursive: true }) }
          catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error; await mkdir(root, { recursive: true }) }
        }
        configRoots[harness as keyof typeof configRoots] = root
      }
      isolated.push({ ...integration, configRoots })
    }
    await writeFile(path, JSON.stringify({ ...saved, integrations: isolated.map(item => ({ modelFamilies: [], ...item })) }, null, 2))
    const config = await readConfig(fixture.folder)
    await writeSkills(config, fixture.home, {}, fixture.pkg)
    await writeCapabilities(config, fixture.home, {})
    return await doctor(fixture.folder, fixture.home, fixture.run, fixture.pkg, {})
  } finally { await fixture.close() }
}

test('two lanes that declare two accounts and resolve to one fail doctor', async () => {
  const result = await doctorWith([
    lane('claude-personal', 'claude', 'personal', 'claude-a'),
    lane('claude-dayjob', 'claude', 'dayjob', 'claude-a-copy'),
  ])
  expect(result.code).toBe(1)
  const line = result.stdout.split('\n').find(line => line.startsWith('red accounts'))
  expect(line).toContain('claude-personal')
  expect(line).toContain('claude-dayjob')
  expect(line).toContain('fix:')
})

test('a lane declares its account and one config root per harness', async () => {
  const answers = ['nova', '/tmp/instance', 'codex', '', '']
  const config = await questions(async () => answers.shift()!, '/tmp/home')
  const declared = { name: 'claude-dayjob', harness: 'claude', modelFamilies: [], account: 'dayjob', configRoots: { claude: '/srv/dayjob/claude', codex: '/srv/dayjob/codex' } }
  expect(validateConfig({ ...config, integrations: [declared] }).integrations?.[0]).toMatchObject({ account: 'dayjob', configRoots: { codex: '/srv/dayjob/codex' } })
  expect(() => validateConfig({ ...config, integrations: [{ ...declared, configRoots: { claude: 'relative/root' } }] })).toThrow('integrations configRoots')
  expect(() => validateConfig({ ...config, integrations: [{ ...declared, configRoots: { gemini: '/srv/x' } }] })).toThrow('Unknown harness')
  expect(() => validateConfig({ ...config, integrations: [{ ...declared, account: 'two words' }] })).toThrow('integrations account')
  expect(() => validateConfig({ ...config, integrations: [declared, declared] })).toThrow('unique integration names')
})

test('a lane that declares an account must give its own harness a root', async () => {
  const answers = ['nova', '/tmp/instance', 'codex', '', '']
  const config = await questions(async () => answers.shift()!, '/tmp/home')
  const declared = { name: 'claude-dayjob', harness: 'claude', modelFamilies: [], account: 'dayjob' }
  for (const configRoots of [undefined, {}, { codex: '/srv/dayjob/codex' }]) {
    expect(() => validateConfig({ ...config, integrations: [{ ...declared, configRoots }] })).toThrow('integrations configRoots')
  }
  expect(validateConfig({ ...config, integrations: [{ name: 'claude-spare', harness: 'claude', modelFamilies: [] }] }).integrations).toHaveLength(1)
})

test('the chat names an integration lane that holds a root for its harness', async () => {
  const answers = ['nova', '/tmp/instance', 'claude', '', '']
  const config = await questions(async () => answers.shift()!, '/tmp/home')
  const integrations = [{ name: 'claude-dayjob', harness: 'claude', modelFamilies: [], account: 'dayjob', configRoots: { claude: '/srv/dayjob/claude' } }]
  expect(validateConfig({ ...config, chat: { harness: 'claude', integration: 'claude-dayjob' }, integrations }).chat.integration).toBe('claude-dayjob')
  expect(() => validateConfig({ ...config, chat: { harness: 'claude', integration: 'claude-other' }, integrations })).toThrow('chat.integration')
  expect(() => validateConfig({ ...config, chat: { harness: 'codex', integration: 'claude-dayjob' }, integrations })).toThrow('chat.integration')
  expect(() => validateConfig({ ...config, chat: { harness: 'claude', integration: 'claude-dayjob' } })).toThrow('chat.integration')
})

test('Claude and Codex name their account from a recorded file; the rest say unknown', async () => {
  expect(await readAccount('claude', fixtureRoot('claude-a'))).toMatchObject({ kind: 'account', id: '0a1b2c3d-0000-4000-8000-00000000000a' })
  expect(await readAccount('claude', fixtureRoot('claude-a-copy'))).toMatchObject({ kind: 'account', id: '0a1b2c3d-0000-4000-8000-00000000000a' })
  expect(await readAccount('claude', fixtureRoot('claude-b'))).toMatchObject({ kind: 'account', id: '0a1b2c3d-0000-4000-8000-00000000000b' })
  expect(await readAccount('codex', fixtureRoot('codex-a'))).toMatchObject({ kind: 'account', id: 'acct-fixture-a' })
  expect(await readAccount('claude', fixtureRoot('claude-empty'))).toMatchObject({ kind: 'unknown', why: expect.stringContaining('oauthAccount.accountUuid') })
  expect(await readAccount('claude', fixtureRoot('no-such-root'))).toMatchObject({ kind: 'unknown', why: expect.stringContaining('no .claude.json') })
  expect(await readAccount('codex', fixtureRoot('claude-a'))).toMatchObject({ kind: 'unknown' })
  for (const [harness, root] of [['cursor', 'cursor-a'], ['copilot', 'cursor-a'], ['pi', 'pi-a'], ['opencode', 'pi-a']] as const) {
    expect(await readAccount(harness, fixtureRoot(root))).toMatchObject({ kind: 'unknown' })
  }
})

test('a reading never carries a token', async () => {
  expect(JSON.stringify(await readAccount('codex', fixtureRoot('codex-a')))).not.toContain('fixture-not-a-token')
})

const accountsLine = (stdout: string): string | undefined => stdout.split('\n').find(line => /^(?:green|red) accounts/.test(line))

test('two lanes, two accounts, two roots pass doctor', async () => {
  const result = await doctorWith([lane('claude-personal', 'claude', 'personal', 'claude-a'), lane('claude-dayjob', 'claude', 'dayjob', 'claude-b')])
  expect(accountsLine(result.stdout)).toBe('green accounts')
  expect(result).toMatchObject({ code: 0, stderr: '' })
})

test('one lane with no declared account passes doctor', async () => {
  const result = await doctorWith([{ name: 'claude-personal', harness: 'claude', configRoots: { claude: fixtureRoot('claude-a') } }])
  expect(accountsLine(result.stdout)).toBe('green accounts (no lane declares an account)')
  expect(result.code).toBe(0)
})

test('Codex lanes on one auth file account fail doctor', async () => {
  const result = await doctorWith([lane('codex-a', 'codex', 'first', 'codex-a'), lane('codex-b', 'codex', 'second', 'codex-a-copy')])
  expect(result.code).toBe(1)
  expect(accountsLine(result.stdout)).toMatch(/^red accounts: .*codex-a \(first\) and codex-b \(second\).*one codex account/)
})

test('two lanes on one account name are one lane shared, not a clash', async () => {
  const result = await doctorWith([lane('claude-one', 'claude', 'shared', 'claude-a'), lane('claude-two', 'claude', 'shared', 'claude-a-copy')])
  expect(accountsLine(result.stdout)).toBe('green accounts')
})

test('one lane on a harness that names no account says unknown and passes', async () => {
  const result = await doctorWith([lane('cursor-one', 'cursor', 'first', 'cursor-a')])
  expect(accountsLine(result.stdout)).toBe('green accounts (unknown: cursor)')
  expect(result.code).toBe(0)
})

test('two accounts on a harness that names no account cannot be told apart, so doctor fails', async () => {
  const apart = await doctorWith([lane('cursor-one', 'cursor', 'first', 'cursor-a'), lane('cursor-two', 'cursor', 'second', 'pi-a')])
  expect(apart.code).toBe(1)
  expect(accountsLine(apart.stdout)).toMatch(/^red accounts \(unknown: cursor\): Error: cannot verify cursor-one \(first\) on cursor: browser login.*cannot verify cursor-two \(second\)/)
  const shared = await doctorWith([lane('cursor-one', 'cursor', 'first', 'cursor-a'), lane('cursor-two', 'cursor', 'second', 'cursor-a')])
  expect(shared.code).toBe(1)
  expect(accountsLine(shared.stdout)).toContain('one cursor config root')
})

test('a Claude root with no recorded login cannot be told apart from another account, so doctor fails', async () => {
  const empty = await doctorWith([lane('claude-one', 'claude', 'first', 'claude-empty'), lane('claude-two', 'claude', 'second', 'claude-b')])
  expect(empty.code).toBe(1)
  expect(accountsLine(empty.stdout)).toMatch(/^red accounts \(unknown: claude\): Error: cannot verify claude-one \(first\) on claude: .claude.json records no oauthAccount.accountUuid/)
  const missing = await doctorWith([lane('claude-one', 'claude', 'first', 'no-such-root'), lane('claude-two', 'claude', 'second', 'claude-b')])
  expect(missing.code).toBe(1)
  expect(accountsLine(missing.stdout)).toContain('cannot verify claude-one (first) on claude: no .claude.json in the root')
})

test('a lane with no account beside lanes that declare one fails doctor', async () => {
  const result = await doctorWith([
    lane('claude-personal', 'claude', 'personal', 'claude-a'),
    lane('claude-dayjob', 'claude', 'dayjob', 'claude-b'),
    { name: 'claude-spare', harness: 'claude', configRoots: { claude: fixtureRoot('claude-a-copy') } },
  ])
  expect(result.code).toBe(1)
  expect(accountsLine(result.stdout)).toContain('claude-spare declares no account beside claude lanes that do')
})

test('one account name that resolves to two logins fails doctor', async () => {
  const result = await doctorWith([lane('claude-one', 'claude', 'shared', 'claude-a'), lane('claude-two', 'claude', 'shared', 'claude-b')])
  expect(result.code).toBe(1)
  expect(accountsLine(result.stdout)).toContain('lanes claude-one and claude-two declare one account (shared) but resolve to 2 claude accounts')
})
