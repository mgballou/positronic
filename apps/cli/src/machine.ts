import { readdir } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { readMetadata } from '@positronic/runtime'
import { stateHome } from './control.js'
import type { Env } from './control.js'

export type Machine = { skipSkillFolders: string[]; claudeRoots: string[] }
export async function machineConfig(home: string, env: Env = {}): Promise<Machine> {
  const base = stateHome(env, home)
  const path = join(base, 'positronic/machine/machine.json')
  const text = await readMetadata([base], path)
  const value: unknown = text === null ? {} : JSON.parse(text)
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('machine.json must be an object')
  const record = value as Record<string, unknown>
  const list = (key: string): string[] => {
    const values = record[key] ?? []
    if (!Array.isArray(values) || !values.every(v => typeof v === 'string' && isAbsolute(v))) throw new Error(`machine.${key} must list absolute paths`)
    return values as string[]
  }
  return { skipSkillFolders: list('skipSkillFolders'), claudeRoots: list('claudeRoots') }
}

export async function claudeRoots(home: string, machine: Machine, env: Env): Promise<string[]> {
  const entries = await readdir(home, { withFileTypes: true })
  const managed: string[] = []
  for (const base of new Set([join(home, '.config/positronic'), ...(env['XDG_CONFIG_HOME'] ? [join(env['XDG_CONFIG_HOME'], 'positronic')] : [])])) {
    try {
      for (const entry of await readdir(base, { withFileTypes: true })) if (entry.isDirectory() && /^[a-z][a-z0-9_-]*$/.test(entry.name)) managed.push(join(base, entry.name, 'claude'))
    } catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error }
  }
  return [...new Set([join(home, '.claude'), ...entries.filter(e => e.isDirectory() && /^\.claude(?:-|$)/.test(e.name)).map(e => join(home, e.name)), ...managed, ...machine.claudeRoots, ...(env['CLAUDE_CONFIG_DIR'] ? [env['CLAUDE_CONFIG_DIR']] : [])])]
}
