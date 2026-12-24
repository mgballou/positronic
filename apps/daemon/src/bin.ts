import { parseArgs } from 'node:util'
import { boot } from './main.js'
import type { BootResult } from './main.js'
import { SAFE_RUN_ID } from './inputs.js'
import { exitCode } from './exit-code.js'
import { runWithExit } from './run-loop.js'

const abort = new AbortController()
process.on('SIGINT', () => abort.abort('SIGINT'))
process.on('SIGTERM', () => abort.abort('SIGTERM'))

async function main(): Promise<number> {
  let lane: string, args: string[]
  try {
    const value = { type: 'string' } as const
    const { values } = parseArgs({ options: { config: value, lane: value, run: value, until: value } })
    if (!values.config || !values.lane || (values.run !== undefined && !SAFE_RUN_ID.test(values.run)) ||
        (values.until !== undefined && !/^([01]\d|2[0-3]):[0-5]\d$/.test(values.until))) throw new Error('Invalid daemon arguments')
    lane = values.lane
    args = ['--config', values.config, '--lane', lane]
    if (values.run !== undefined) args.push('--run', values.run)
    if (values.until !== undefined) args.push('--until', values.until)
  } catch {
    console.error('usage: daemon --config <folder> --lane <lane> [--run <id>] [--until HH:MM]')
    return exitCode.badArguments
  }

  let session: BootResult
  try {
    session = await boot(args) as BootResult
  } catch (error) {
    console.error(String(error))
    return exitCode.refused
  }
  if ('kind' in session) {
    if (session.reason === 'live') console.log(`Lane ${lane} already runs as ${session.run} under pid ${session.pid}`)
    return exitCode.finished
  }
  const { code } = await runWithExit(session, { signal: abort.signal })
  if (code === exitCode.killed) console.error(`Stopped by ${abort.signal.reason}`)
  if (code === exitCode.fault) console.error('Run stopped on a daemon fault')
  return code
}

process.exitCode = await main()
