import { stat, mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import type { InstanceList, MachineInstance } from '@positronic/records'
import { machineLocks } from '@positronic/locks'
import { herdrSession, repository, runHerdr } from '@positronic/runtime'
import type { Command } from './command.js'
import { command } from './command.js'
import type { Env } from './control.js'
import type { InstallConfig } from './install-config.js'

const stateBase = (home: string, env: Env): string => {
  const state = env['XDG_STATE_HOME']
  return state && isAbsolute(state) ? state : join(home, '.local', 'state')
}

const configBase = (home: string, env: Env): string => {
  const config = env['XDG_CONFIG_HOME']
  return config && isAbsolute(config) ? config : join(home, '.config')
}

const listPath = (home: string, env: Env): string => join(stateBase(home, env), 'positronic/machine/instances.json')

const entries = repository('instanceList')

export async function readInstanceList(home = homedir(), env: Env = process.env): Promise<InstanceList> {
  return await entries.read(listPath(home, env)) ?? { instances: [] }
}

const instanceEntry = (config: InstallConfig, home: string, env: Env, asksFrom: string[] = []): MachineInstance => ({
  name: config.name,
  folder: resolve(config.folder),
  session: config.session,
  // herdr's own session keeps its socket at the top of herdr's folder; every other one under sessions/.
  socket: config.session === 'default' ? join(configBase(home, env), 'herdr/herdr.sock') : join(configBase(home, env), 'herdr/sessions', config.session, 'herdr.sock'),
  chatRole: config.name,
  asks: { from: asksFrom },
})

// Each instance owns its name, folder and herdr session; a refresh must match all three owners.
const conflict = (list: InstanceList, entry: MachineInstance): string | undefined => {
  for (const instance of list.instances) {
    const sameName = instance.name === entry.name
    const sameFolder = resolve(instance.folder) === entry.folder
    if (sameName && !sameFolder) return `Name ${entry.name} is already registered for ${instance.folder}; fix: choose another name, or remove that entry from the machine instance list if the instance moved`
    if (!sameName && sameFolder) return `Folder is already registered as ${instance.name}; fix: choose its existing name or another folder`
    if (!sameName && (instance.session === entry.session || instance.socket === entry.socket)) return `Herdr session ${entry.session} is already registered to ${instance.name}; fix: choose another herdr session`
  }
  return undefined
}

export async function claimInstance(config: InstallConfig, home = homedir(), env: Env = process.env): Promise<void> {
  const problem = conflict(await readInstanceList(home, env), instanceEntry(config, home, env))
  if (problem) throw new Error(problem)
}

export async function registerInstance(config: InstallConfig, home = homedir(), env: Env = process.env): Promise<void> {
  const file = listPath(home, env)
  await mkdir(join(stateBase(home, env), 'positronic/machine'), { recursive: true })
  const locks = machineLocks({ instance: config.name, root: join(stateBase(home, env), 'positronic/machine/locks') })
  const acquired = await locks.acquire({ kind: 'resource', resource: 'instance-list' }, { wait: 5000 })
  if (acquired.kind === 'busy') throw new Error(`Machine instance list is busy; fix: retry registration (held by ${acquired.holder.instance})`)
  try {
    const current = await entries.read(file) ?? { instances: [] }
    const problem = conflict(current, instanceEntry(config, home, env))
    if (problem) throw new Error(problem)
    const existing = current.instances.find(instance => instance.name === config.name)
    const next = instanceEntry(config, home, env, existing?.asks.from ?? [])
    const instances = [...current.instances.filter(instance => instance.name !== config.name), next].sort((a, b) => a.name.localeCompare(b.name))
    await entries.write(file, { instances })
  } finally {
    await acquired.lock.release()
  }
}

export async function checkInstanceList(config: Pick<InstallConfig, 'name' | 'folder'>, home = homedir(), env: Env = process.env, run: Command = command): Promise<void> {
  const list = await readInstanceList(home, env)
  const current = list.instances.find(instance => instance.name === config.name && resolve(instance.folder) === resolve(config.folder))
  if (!current) throw new Error(`instance ${config.name} is not registered; run positronic init --force`)
  for (const instance of list.instances) {
    try {
      if (!(await stat(instance.folder)).isDirectory()) throw new Error(`instance ${instance.name} folder is not a directory: ${instance.folder}`)
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') throw new Error(`dead instance ${instance.name}: folder is missing: ${instance.folder}`)
      throw error
    }
    // The chat check covers this instance's own session; peers are reached only through their entries.
    if (instance === current) continue
    try { runHerdr(run, herdrSession(instance), 'workspace', 'list') } catch {
      throw new Error(`dead instance ${instance.name}: herdr session ${instance.session} does not answer`)
    }
  }
}
