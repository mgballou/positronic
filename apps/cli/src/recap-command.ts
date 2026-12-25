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

/**
 * The run asked for, or the newest. A run is as old as its receipt, because `recap` can write a
 * page long after the run; only a run with no receipt is dated by its page.
 */
async function findRun(dir: string, run: string | undefined, suffix: string) {
  let newest: { run: string; time: number } | undefined
  const entries = await readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  const files = new Set(entries.filter(entry => entry.isFile()).map(entry => entry.name))
  for (const name of files) {
    const extension = name.endsWith('.json') ? '.json' : suffix
    if (!name.endsWith(extension)) continue
    const id = name.slice(0, -extension.length)
    if (!runName.test(id) || (run !== undefined && id !== run)) continue
    if (extension !== '.json' && files.has(id + '.json')) continue
    const time = (await stat(join(dir, name))).mtimeMs
    if (!newest || time > newest.time || (time === newest.time && id > newest.run)) newest = { run: id, time }
  }
  return newest?.run
}

/**
 * The page asked for, or one made now from the run's receipt. A run recorded before the daemon
 * wrote pages has only its receipt.
 */
async function recapPage(dir: string, asked: string | undefined, suffix: '.md' | '.html'): Promise<string | undefined> {
  const run = await findRun(dir, asked, suffix)
  if (run === undefined) return undefined
  const path = join(dir, run + suffix)
  if (await readText(path) !== null) return path
  let pages: ReturnType<typeof renderRecap>
  try {
    pages = renderRecap(JSON.parse(await readText(join(dir, run + '.json')) ?? '') as RecapData)
  } catch {
    throw new Error(`The recap receipt for ${run} cannot be read`)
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
