import { mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { readMetadata, readText, replaceFile } from '@positronic/runtime'
import type { InstallConfig } from './install-config.js'
import { harnessRoot, launchRoot } from './install-config.js'
import { rootVariables, shellQuote } from './chat.js'
import { binaries } from './prerequisites.js'
import type { Command } from './command.js'

/** Record Claude's documented folder-trust bit in the login's own config file. */
export async function trustClaudeFolder(
  folder: string,
  home = homedir(),
  env: Readonly<Record<string, string | undefined>> = {},
): Promise<boolean> {
  const root = env['CLAUDE_CONFIG_DIR'] || home
  const path = join(root, '.claude.json')
  let raw: string | null
  try { raw = await readText(path) } catch { return false }
  if (raw === null) return false
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { return false }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return false
  const state = parsed as Record<string, unknown>
  const projects = typeof state['projects'] === 'object' && state['projects'] !== null && !Array.isArray(state['projects'])
    ? state['projects'] as Record<string, unknown> : {}
  const prior = typeof projects[folder] === 'object' && projects[folder] !== null && !Array.isArray(projects[folder])
    ? projects[folder] as Record<string, unknown> : {}
  if (prior['hasTrustDialogAccepted'] === true) return true
  const next = { ...state, projects: { ...projects, [folder]: { ...prior, hasTrustDialogAccepted: true } } }
  const indentation = raw.split('\n').find(line => /^ +\S/.test(line))
  const spacing = indentation === undefined ? 2 : indentation.length - indentation.trimStart().length
  try {
    await replaceFile(path, `${JSON.stringify(next, null, spacing)}\n`)
    return true
  } catch {
    return false
  }
}

export async function folderTrust(config: InstallConfig, home = homedir()): Promise<string[]> {
  const instructions: string[] = []
  for (const harness of new Set([config.chat.harness, ...config.tasks.harnesses])) {
    const integration = harness === config.chat.harness ? config.chat.integration : undefined
    const override = launchRoot(config, harness, integration)
    if (harness === 'codex') {
      const codexHome = harnessRoot(config, harness, home, integration)
      await mkdir(codexHome, { recursive: true })
      const path = join(codexHome, 'config.toml')
      const text = await readMetadata([codexHome], path) ?? ''
      const header = `[projects.${JSON.stringify(config.folder)}]`
      // Refuse an existing table rather than append duplicate TOML keys.
      const offset = text.indexOf(header)
      let updated = text
      if (offset < 0) updated += `\n${header}\ntrust_level = "trusted"\n`
      else {
        const end = text.indexOf('\n[', offset + header.length)
        const limit = end < 0 ? text.length : end
        const table = text.slice(offset, limit)
        const trusted = /trust_level\s*=/.test(table) ? table.replace(/trust_level\s*=\s*"[^"]*"/, 'trust_level = "trusted"') : `${table}\ntrust_level = "trusted"\n`
        updated = text.slice(0, offset) + trusted + text.slice(limit)
      }
      await replaceFile(path, updated)
    } else if (harness === 'claude') {
      const env = override === undefined ? {} : { CLAUDE_CONFIG_DIR: override }
      if (!(await trustClaudeFolder(config.folder, home, env))) {
        const prefix = override === undefined ? '' : `env ${rootVariables[harness]}=${shellQuote(override)} `
        instructions.push(`${harness}: run once and accept trust for this folder: cd ${shellQuote(config.folder)} && ${prefix}${binaries[harness]}`)
      }
    } else if (harness === 'cursor' || harness === 'copilot') {
      const env = override === undefined ? '' : `env ${rootVariables[harness]}=${shellQuote(override)} `
      instructions.push(`${harness}: run once and accept trust for this folder: cd ${shellQuote(config.folder)} && ${env}${binaries[harness]}`)
    }
  }
  return instructions
}

export function firstCommit(config: InstallConfig, run: Command): void
export function firstCommit(config: InstallConfig, run: Command, beforeCommit: () => Promise<void>): Promise<void>
export function firstCommit(config: InstallConfig, run: Command, beforeCommit?: () => Promise<void>): void | Promise<void> {
  const identity = ['user.name', 'user.email'].map(key => run('git', ['config', key]).trim())
  if (identity.some(value => !value)) throw new Error('Git identity missing; fix: set git user.name and user.email before init')
  run('git', ['init'], config.folder)
  run('git', ['config', 'user.name', identity[0]!], config.folder)
  run('git', ['config', 'user.email', identity[1]!], config.folder)
  const commit = () => {
    const paths = run('git', ['ls-files', '--others', '--exclude-standard', '-z'], config.folder).split('\0').filter(Boolean)
    run('git', ['--literal-pathspecs', 'add', '--', ...paths], config.folder)
    run('git', ['commit', '--no-gpg-sign', '-m', 'Initialize Positronic instance'], config.folder)
  }
  if (beforeCommit) return beforeCommit().then(commit)
  commit()
}
