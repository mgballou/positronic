import { mkdir, writeFile, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { installFixture } from './install-fixture.js'
import { init } from '../src/install.js'
import { readConfig, writeConfig } from '../src/install-config.js'
import { writeCapabilities } from '../src/capabilities.js'
import { doctor } from '../src/doctor.js'

test('capabilities list every category without credentials and doctor refuses staleness', async () => {
  const fixture = await installFixture()
  try {
    await init([], fixture.ask(), fixture.home, fixture.run, fixture.pkg, '24.0.0', {})
    const config = await readConfig(fixture.folder)
    config.integrations = [{ name: 'local-codex', harness: 'codex', modelFamilies: ['gpt'] }]
    config.lanes = [{ name: 'night', at: '23:00', on: false }]
    await writeFile(join(fixture.home, '.codex/config.toml'), '[mcp_servers.recall]\ncommand="memex"\n[mcp_servers.recall.env]\nAPI_TOKEN="SECRET_CREDENTIAL"\n')
    await writeConfig(config)
    expect((await doctor(config.folder, fixture.home, fixture.run, fixture.pkg, {})).stdout).toContain('red capabilities')
    await writeCapabilities(config, fixture.home)
    const text = await readFile(join(config.folder, 'CAPABILITIES.json'), 'utf8')
    const page = JSON.parse(text)
    expect(page).toMatchObject({ chat: 'codex', tasks: ['codex'], integrations: [{ name: 'local-codex', modelFamilies: ['gpt'] }], mcp: { codex: { names: ['recall'] } }, lanes: [{ name: 'night', on: false }], handoffHarnesses: ['codex'] })
    expect(page.skills).toContain('asking-nova')
    expect(text).not.toMatch(/SECRET_CREDENTIAL|API_TOKEN|command/)
    expect((await doctor(config.folder, fixture.home, fixture.run, fixture.pkg, {})).code).toBe(0)
    await writeFile(join(fixture.home, '.codex/config.toml'), '[mcp_servers.changed]\n')
    expect((await doctor(config.folder, fixture.home, fixture.run, fixture.pkg, {})).stdout).toContain('red capabilities')
    const accountRoot = join(fixture.root, 'codex-account')
    config.integrations = [{ name: 'local-codex', harness: 'codex', modelFamilies: ['gpt'], configRoots: { codex: accountRoot } }]
    config.chat.integration = 'local-codex'
    await mkdir(accountRoot, { recursive: true })
    await writeFile(join(accountRoot, 'config.toml'), '[mcp_servers.account_server]\n')
    await writeConfig(config)
    await writeCapabilities(config, fixture.home)
    expect(JSON.parse(await readFile(join(config.folder, 'CAPABILITIES.json'), 'utf8')).mcp.codex.names).toEqual(['account_server'])
  } finally { await fixture.close() }
})
