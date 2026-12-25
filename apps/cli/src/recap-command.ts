import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { parseArgs } from 'node:util'

import { readText, replaceFile } from '@positronic/runtime'
import type { RecapData } from '@positronic/deciding'
import { renderRecap } from '../../../renderers/recap/index.js'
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
    const time = (await stat(path)).mtimeMs
    if (!newest || time > newest.time || (time === newest.time && path > newest.path)) newest = { path, time }
  }
  return newest && { ...newest, run: newest.path.slice(dir.length + 1, -suffix.length) }
}

/**
 * The page asked for, or one made now from the run's receipt. A run recorded before the daemon
 * wrote pages has only its receipt, and a newer receipt outranks an older run that has a page.
 */
async function recapPage(dir: string, run: string | undefined, suffix: '.md' | '.html'): Promise<string | undefined> {
  const page = await findRecap(dir, run, suffix)
  const receipt = await findRecap(dir, run, '.json')
  // The daemon writes a run's receipt just before its pages, so its own page is never older news.
  if (page && (!receipt || page.run === receipt.run || page.time >= receipt.time)) return page.path
  if (!receipt) return undefined
  const path = join(dir, receipt.run + suffix)
  if (await readText(path) !== null) return path
  let pages: ReturnType<typeof renderRecap>
  try {
    pages = renderRecap(JSON.parse(await readText(receipt.path) ?? '') as RecapData)
  } catch {
    throw new Error(`The recap receipt for ${receipt.run} cannot be read`)
  }
  await replaceFile(path, suffix === '.md' ? pages.markdown : pages.html)
  return path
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
    const path = await recapPage(dir, run, values.path ? '.html' : '.md')
    const stdout = path === undefined ? null : values.path ? path + '\n' : await readText(path)
    if (stdout === null) throw new Error(`No ${values.path ? 'HTML' : 'Markdown'} recap found for ${run ?? name}`)
    return { code: 0, stdout, stderr: '' }
  } catch (error) {
    return { code: 1, stdout: '', stderr: `${error instanceof Error ? error.message : String(error)}\n` }
  }
}
