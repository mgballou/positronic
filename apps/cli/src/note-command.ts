import { parseArgs } from 'node:util'
import { leaveNote } from '../../../packages/runtime/src/notes.js'
import { stateDir } from './control.js'
import { readConfig } from './install-config.js'

export async function noteCommand(args: string[]): Promise<string> {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true, options: { lane: { type: 'string' }, folder: { type: 'string' } },
  })
  const text = positionals.join(' ')
  if (!text.trim()) throw new Error('usage: positronic note <words> [--lane <lane>] [--folder <folder>]')
  const config = await readConfig(values.folder ?? '.')
  const lane = values.lane ?? null
  if (lane !== null && !config.lanes.some(candidate => candidate.name === lane)) throw new Error(`Unknown lane: ${lane}`)
  await leaveNote(stateDir(config.name, process.env), lane, text)
  return `Note saved for the next wake${lane === null ? '' : ' of ' + lane}.\n`
}
