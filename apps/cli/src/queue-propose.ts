import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'

import { defaultLocksRoot, machineLocks } from '@positronic/locks'
import { fileProposal, proposalSlug, readText } from '@positronic/runtime'
import type { ProposalFiled } from '@positronic/runtime'

import type { Result } from './control.js'
import { readConfig } from './install-config.js'
import type { InstallConfig } from './install-config.js'

const usage = 'usage: positronic queue propose --lane <lane> --title <words> --brief-file <file> [--folder <instance folder>] [--cwd <task folder>]\n'

type Asked = { readonly lane: string; readonly title: string; readonly briefFile: string; readonly folder: string; readonly cwd?: string }

function askedFor(args: readonly string[]): Asked | null {
  const text = { type: 'string' } as const
  try {
    const { values } = parseArgs({
      args: [...args], strict: true, allowPositionals: false,
      options: { lane: text, title: text, 'brief-file': text, folder: text, cwd: text },
    })
    if (!values.lane || !values.title || !values['brief-file']) return null
    return {
      lane: values.lane, title: values.title, briefFile: values['brief-file'], folder: values.folder ?? process.cwd(),
      ...(values.cwd === undefined ? {} : { cwd: values.cwd }),
    }
  } catch {
    return null
  }
}

/** File one brief as a row the lane's next run can start, and print where it went. */
export async function queuePropose(args: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<Result> {
  const asked = askedFor(args)
  if (asked === null) return { code: 2, stdout: '', stderr: usage }
  try {
    const config = await readConfig(asked.folder)
    const lane = config.lanes.find((candidate) => candidate.name === asked.lane)
    if (lane === undefined) {
      throw new Error(`no lane ${asked.lane} in this instance; its lanes: ${config.lanes.map(({ name }) => name).join(', ') || 'none'}`)
    }
    const brief = await readText(resolve(asked.briefFile))
    if (brief === null) throw new Error(`missing brief file ${asked.briefFile}`)
    const cwd = resolve(asked.cwd ?? config.folder)
    if (!(await stat(cwd).catch(() => null))?.isDirectory()) throw new Error(`task folder ${cwd} is not a folder`)
    return report(await fileAlone(config, { lane: lane.name, title: asked.title, brief, cwd }, env), lane, cwd)
  } catch (error) {
    return { code: 1, stdout: '', stderr: `queue propose: ${error instanceof Error ? error.message : String(error)}\n` }
  }
}

/** `fileProposal` looks for the name in every lane and then writes, so two filings of one name take turns. */
async function fileAlone(
  config: InstallConfig,
  proposal: { readonly lane: string; readonly title: string; readonly brief: string; readonly cwd: string },
  env: NodeJS.ProcessEnv,
): Promise<ProposalFiled> {
  const { title: name, ...rest } = proposal
  const locks = machineLocks({ instance: config.name, root: defaultLocksRoot(env, env['HOME'] ?? homedir()) })
  const acquired = await locks.acquire({ kind: 'resource', resource: `queue-propose-${config.name}-${proposalSlug(name)}` }, { wait: 5000 })
  if (acquired.kind !== 'held') throw new Error('another filing of this name is under way; try again')
  try {
    return await fileProposal({ folder: config.folder, name, ...rest })
  } finally {
    await acquired.lock.release()
  }
}

function report(filed: ProposalFiled, lane: { readonly name: string; readonly on: boolean }, cwd: string): Result {
  if (!filed.filed && filed.why === 'name-taken') {
    return {
      code: 1, stdout: '',
      stderr: `queue propose: the name ${filed.name} is taken by another brief; choose another title\nRow: ${filed.rowPath}\nBrief: ${filed.briefPath}\n`,
    }
  }
  const where = `Row: ${filed.rowPath}\nBrief: ${filed.briefPath}\n`
  if (!filed.filed) return { code: 0, stdout: `Already filed: ${filed.name}\n${where}`, stderr: '' }
  const off = lane.on ? '' : `Lane ${lane.name} is off, so no run starts this row until it is on.\n`
  return { code: 0, stdout: `Filed ${filed.name} in lane ${lane.name}\n${where}Starts in: ${cwd}\n${off}`, stderr: '' }
}
