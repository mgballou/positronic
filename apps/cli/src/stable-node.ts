import { access, realpath } from 'node:fs/promises'
import { delimiter, isAbsolute, join } from 'node:path'
import type { Env } from './control.js'

export async function stableNode(executable: string, env: Env): Promise<string> {
  const target = await realpath(executable)
  for (const candidate of [executable, ...(env['PATH'] ?? '').split(delimiter).filter(isAbsolute).map(directory => join(directory, 'node'))]) {
    if (candidate.includes('/Cellar/')) continue
    try {
      await access(candidate)
      if (await realpath(candidate) === target) return candidate
    } catch { /* not this Node */ }
  }
  throw new Error('No stable Node path; fix: add a non-Cellar node symlink to PATH')
}
