import { join } from 'node:path'

import { machineLocks } from '@positronic/locks'
import type { HandoffChain } from '@positronic/runtime'

import type { InstallConfig } from './install-config.js'
import { stateDir } from './control.js'

export const handoffChainsDir = (config: InstallConfig, env: NodeJS.ProcessEnv): string =>
  join(stateDir(config.name, env), 'work', 'handoff-chains')

export const handoffChainPath = (config: InstallConfig, id: string, env: NodeJS.ProcessEnv): string => {
  if (!/^c-[a-f0-9]{12}$/.test(id)) throw new Error(`${id} is not a handoff chain id`)
  return join(handoffChainsDir(config, env), `${id}.json`)
}

/** Every chain mutation, including calls out to the harness or chat, holds this lock. */
export const withHandoffChainLock = async <T>(
  config: InstallConfig, id: string, env: NodeJS.ProcessEnv, operation: () => Promise<T>,
): Promise<T> => {
  handoffChainPath(config, id, env)
  const locks = machineLocks({ instance: config.name, root: join(handoffChainsDir(config, env), '.locks') })
  const acquired = await locks.acquire({ kind: 'resource', resource: id }, { wait: 120_000 })
  if (acquired.kind === 'busy') throw new Error(`Handoff chain ${id} is busy; retry when its current command finishes`)
  try {
    return await operation()
  } finally {
    await acquired.lock.release()
  }
}

/** Carry the full recorded result into the next ask, not just its summary. */
export const nextHandoffAsk = (step: HandoffChain['steps'][number], previous: HandoffChain['steps'][number] | undefined): string => {
  if (previous?.result === null || previous === undefined) return step.ask
  return `${step.ask}\n\n--\nThe preceding chain step reported done with this result:\n${JSON.stringify(previous.result, null, 2)}\n`
}
