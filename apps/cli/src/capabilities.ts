import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { readScopedText, replaceFile } from '@positronic/runtime'
import { harnessRoot } from './install-config.js'
import type { InstallConfig, Harness } from './install-config.js'
import type { Env } from './control.js'
import { linked, skillFolders } from './skills.js'
import { metadataScope } from './instance-scope.js'
import { mcpNames } from './mcp-names.js'

type MCP = { names: string[]; status: string }
const mcpFiles: Record<Harness, string[]> = {
  claude: ['.claude.json', '.mcp.json'], cursor: ['mcp.json'], copilot: ['mcp-config.json'],
  codex: ['config.toml'], pi: [], opencode: ['opencode.json', 'opencode.jsonc'], agy: [],
}
const projectMcpFiles: Record<Harness, string[]> = {
  claude: ['.mcp.json'], cursor: ['.cursor/mcp.json'], copilot: ['.mcp.json', '.github/mcp.json'],
  codex: ['.codex/config.toml'], pi: [], opencode: ['opencode.json', 'opencode.jsonc', '.opencode/opencode.json', '.opencode/opencode.jsonc'], agy: [],
}

async function mcpServers(config: InstallConfig, harness: Harness, home: string): Promise<MCP> {
  const names = new Set<string>()
  let status = 'no servers configured'
  const root = harnessRoot(config, harness, home, harness === config.chat.harness ? config.chat.integration : undefined)
  for (const file of mcpFiles[harness]) {
    try {
      const text = await readScopedText(metadataScope(config, [root]), 'metadata', join(root, file))
      if (text === null) continue
      for (const name of mcpNames(text, file)) names.add(name)
      status = 'read'
    } catch { status = 'not read: config inaccessible or format unsupported' }
  }
  for (const file of projectMcpFiles[harness]) {
    try {
      const text = await readScopedText(metadataScope(config), 'metadata', join(config.folder, file))
      if (text === null) continue
      for (const name of mcpNames(text, file)) names.add(name)
      status = 'read'
    } catch { status = 'not read: project config inaccessible or format unsupported' }
  }
  return { names: [...names].sort(), status: harness === 'pi' ? 'not read: Pi uses extension-defined MCP' : status }
}

export async function capabilities(config: InstallConfig, home: string, env: Env = {}) {
  const harnesses = [...new Set([config.chat.harness, ...config.tasks.harnesses])]
  const mcp = Object.fromEntries(await Promise.all(harnesses.map(async harness => [harness, await mcpServers(config, harness, home)])))
  const skills = new Set<string>()
  for (const folder of await skillFolders(config, home, env)) {
    try {
      for (const entry of await readdir(folder, { withFileTypes: true })) {
        if (!entry.isDirectory() || await linked(folder, entry.name)) continue
        const path = join(folder, entry.name, 'SKILL.md')
        if (await readScopedText(metadataScope(config, [folder]), 'metadata', path) !== null) skills.add(entry.name)
      }
    } catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error }
  }
  const integrations = config.integrations?.map(lane => ({ name: lane.name, harness: lane.harness, modelFamilies: [...lane.modelFamilies].sort() })) ?? harnesses.map(harness => ({ name: `${config.name}-${harness}`, harness, modelFamilies: [] as string[] }))
  const value = { generated: 'Engine output; do not edit.', chat: config.chat.harness, tasks: config.tasks.harnesses, integrations, mcp, skills: [...skills].sort(), lanes: config.lanes.map(lane => ({ name: lane.name, on: lane.on })), handoffHarnesses: harnesses, asks: ['requirements', 'decisions', 'instance scope'] }
  const json = `${JSON.stringify(value, null, 2)}\n`
  const markdown = `Engine output; do not edit.\n\n# Capabilities\n\nChat harness: ${value.chat}\nTask harnesses: ${value.tasks.join(', ')}\n\nIntegration lanes and model families:\n${integrations.map(lane => `- ${lane.name} (${lane.harness}): ${lane.modelFamilies.join(', ') || 'not discovered'}`).join('\n')}\n\nMCP server names:\n${harnesses.map(h => `- ${h}: ${mcp[h]!.names.join(', ') || 'none'} (${mcp[h]!.status})`).join('\n')}\n\nSkills: ${value.skills.join(', ')}\nLanes: ${value.lanes.map(lane => `${lane.name} ${lane.on ? 'on' : 'off'}`).join(', ') || 'none'}\nHandoff harnesses: ${harnesses.join(', ')}\nAsks: ${value.asks.join(', ')}\n`
  return { json, markdown }
}

export async function writeCapabilities(config: InstallConfig, home: string, env: Env = {}): Promise<void> {
  const page = await capabilities(config, home, env)
  await replaceFile(join(config.folder, 'CAPABILITIES.md'), page.markdown)
  await replaceFile(join(config.folder, 'CAPABILITIES.json'), page.json)
}

export async function checkCapabilities(config: InstallConfig, home: string, env: Env): Promise<void> {
  const page = await capabilities(config, home, env)
  if (await readScopedText(metadataScope(config), 'metadata', join(config.folder, 'CAPABILITIES.md')) !== page.markdown || await readScopedText(metadataScope(config), 'metadata', join(config.folder, 'CAPABILITIES.json')) !== page.json) throw new Error('Capabilities are stale')
}
