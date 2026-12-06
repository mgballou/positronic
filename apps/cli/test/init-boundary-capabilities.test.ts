import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, expect, test } from 'vitest'
import { readConfig, writeConfig } from '../src/install-config.js'
import { readmeRoutes } from './readme-routes.js'
import { closeScratchRelease, scratchInstall } from './scratch-install.js'

afterAll(closeScratchRelease)

test('init writes a Markdown capabilities page from configured harnesses without credentials', async () => {
  const scratch = await scratchInstall()
  try {
    const codexRoot = join(scratch.home, '.codex')
    const cursorRoot = join(scratch.home, '.cursor')
    await mkdir(codexRoot, { recursive: true })
    await mkdir(cursorRoot, { recursive: true })
    await writeFile(join(codexRoot, 'config.toml'), '[mcp_servers.recall]\ncommand = "memex"\n[mcp_servers.recall.env]\nAPI_TOKEN = "SECRET_CAPABILITY_TOKEN"\n')
    await writeFile(join(cursorRoot, 'mcp.json'), JSON.stringify({ mcpServers: { search: { command: 'search-tool', env: { API_TOKEN: 'SECRET_CAPABILITY_TOKEN' } } } }))

    const answers = `nova\n${scratch.folder}\ncodex\ncodex,cursor\nnight@23:00-07:00\n`
    const route = readmeRoutes(await readFile('README.md', 'utf8')).find(candidate => candidate.name === 'install')!
    const initial = scratch.execute(route.code, answers)
    expect(initial).toContain(`Installed nova in ${scratch.folder}`)
    expect(initial).not.toMatch(/^red /m)

    const config = await readConfig(scratch.folder)
    config.integrations = [{ name: 'local-codex', harness: 'codex', modelFamilies: ['reasoning', 'fast'] }]
    await writeConfig(config)
    const refreshed = scratch.execute('positronic init --force', answers)
    expect(refreshed).toContain(`Installed nova in ${scratch.folder}`)
    expect(refreshed).not.toMatch(/^red /m)

    const page = await readFile(join(scratch.folder, 'CAPABILITIES.md'), 'utf8')
    expect(page).toContain('Chat harness: codex')
    expect(page).toContain('Task harnesses: codex, cursor')
    expect(page).toContain('local-codex (codex): fast, reasoning')
    expect(page).toContain('- codex: recall (read)')
    expect(page).toContain('- cursor: search (read)')
    expect(page).toContain('Skills: asking-nova')
    expect(page).toContain('Lanes: night on')
    expect(page).toContain('Handoff harnesses: codex, cursor')
    expect(page).not.toMatch(/SECRET_CAPABILITY_TOKEN|API_TOKEN|memex|search-tool/)
  } finally { await scratch.close() }
}, 300_000)
