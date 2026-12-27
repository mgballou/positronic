import { constants } from 'node:fs'
import { access } from 'node:fs/promises'
import { delimiter, isAbsolute, join } from 'node:path'
import { resolve } from 'node:path'
import { herdrVersionCall } from '@positronic/runtime'
import type { Command } from './command.js'
import { NODE_RANGE, nodeInRange } from './prerequisites.js'
import { jobProgram, jobRuntime, jobVariable } from './schedule-parse.js'

/** The PATH a job runs on when it sets none: launchd's default, or the systemd user manager's. */
const defaultPath = (file: string): string => file.endsWith('.plist') ? '/usr/bin:/bin:/usr/sbin:/sbin' : '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin'

async function onPath(program: string, path: string): Promise<boolean> {
  for (const directory of path.split(delimiter).filter(isAbsolute)) {
    try { await access(join(directory, program), constants.X_OK); return true } catch { /* try the next directory */ }
  }
  return false
}

/**
 * One installed lane job (a plist or a systemd service), judged on what the scheduler runs rather
 * than on the shell doctor runs in: the job's own Node must answer `--version` inside the CLI's
 * range, and herdr, which every lane drives, must be on the job's own PATH.
 */
export async function checkLaneJob(file: string, text: string, run: Command): Promise<void> {
  const node = jobProgram(file, text)
  if (node === undefined) throw new Error(`no Node in ${file}`)
  let version = ''
  try { version = run(node, ['--version']).trim() } catch { /* reported as missing below */ }
  if (!version) throw new Error(`Node ${node} in ${file} is missing or gives no version`)
  if (!nodeInRange(version)) throw new Error(`Node ${node} in ${file} is ${version}, outside ${NODE_RANGE}`)
  const herdr = herdrVersionCall().program
  if (!await onPath(herdr, jobVariable(file, text, 'PATH') ?? defaultPath(file))) throw new Error(`${herdr} is not on the PATH of ${file}`)
}

/** `leaving` is the release an update in progress has yet to move the job off. */
export function checkLaneRelease(file: string, text: string, runtime: string | undefined, leaving?: string): void {
  const actual = jobRuntime(file, text)
  if (runtime === undefined || actual === undefined || ![runtime, leaving].some(wanted => wanted !== undefined && resolve(actual) === resolve(wanted))) {
    throw new Error(`${file} runs release ${actual ?? '(unknown)'}, but config runtime is ${runtime ?? '(unset)'}`)
  }
}
