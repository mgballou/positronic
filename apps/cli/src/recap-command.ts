import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { parseArgs } from 'node:util'

import { readText } from '@positronic/runtime'
import { stateDir, type Result } from './control.js'
import { readConfig } from './install-config.js'

const usage = 'usage: positronic recap [<run>] [--path] [--folder <instance folder>]\n'
const runName = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/

async function findRecap(dir: string, run: string | undefined, suffix: string) {
  let newest: { path: string; time: number } | undefined
  const entries = await readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(suffix)) continue
    const id = entry.name.slice(0, -suffix.length)
    if (!runName.test(id) || (run !== undefined && id !== run)) continue
    const path = join(dir, entry.name)
    if (run !== undefined) return path
    const time = (await stat(path)).mtimeMs
    if (!newest || time > newest.time || (time === newest.time && path > newest.path)) newest = { path, time }
  }
  return newest?.path
}

export async function recapCommand(args: string[]): Promise<Result> {
  const invalid = { code: 2, stdout: '', stderr: usage }
  let parsed
  try {
    parsed = parseArgs({ args, allowPositionals: true, options: { path: { type: 'boolean' }, folder: { type: 'string' } } })
  } catch { return invalid }
  const { values, positionals } = parsed
  const [run] = positionals
  if (positionals.length > 1 || (run !== undefined && !runName.test(run))) return invalid
  try {
    const instance = values.folder === undefined ? process.env.POSITRONIC_INSTANCE : undefined
    const name = instance ?? (await readConfig(values.folder ?? process.cwd())).name
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)) return invalid
    const dir = join(stateDir(name, process.env), 'recaps')
    const path = await findRecap(dir, run, values.path ? '.html' : '.md')
    const stdout = path === undefined ? null : values.path ? path + '\n' : await readText(path)
    if (stdout === null) throw new Error(`No ${values.path ? 'HTML' : 'Markdown'} recap found for ${run ?? name}`)
    return { code: 0, stdout, stderr: '' }
  } catch (error) {
    return { code: 1, stdout: '', stderr: `${error instanceof Error ? error.message : String(error)}\n` }
  }
}
