import { lstat, readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { defaultLocksRoot, machineLocks } from '@positronic/locks'
import { herdrSession, readText, runHerdr } from '@positronic/runtime'
import { isInstanceName, namesFor } from '../../../packages/deciding/src/names.js'
import { rolesSkillName } from '../../../packages/deciding/src/roles.js'
import { activeRuns } from './active-run.js'
import { command } from './command.js'
import type { Command } from './command.js'
import { validateConfig } from './config-validation.js'
import { stateDir } from './control.js'
import type { Env, Result } from './control.js'
import { readConfig } from './install-config.js'
import type { InstallConfig } from './install-config.js'
import { readInstanceList } from './instance-list.js'
import { ownedByInstance, releaseLinkTarget } from './release-link.js'
import { jobDirectory, jobPrefix, jobUsesFolder } from './scheduler-files.js'
import { positronicLaneJob } from './scheduler.js'
import { recallPlan } from './recall-index.js'
import { skillFolders } from './skills.js'

const info = (path: string) => lstat(path).catch((error: NodeJS.ErrnoException) => {
  if (error.code === 'ENOENT') return null
  throw error
})

async function vacant(path: string) {
  if (await info(path)) throw new Error(`Already taken: ${path}`)
}

type Move = { from: string; to: string }
type Agent = { name: string; pane_id?: string; cwd?: string }

function agents(config: InstallConfig, run: Command): Agent[] {
  const reply = JSON.parse(runHerdr(run, herdrSession(config), 'agent', 'list')) as { result: { agents: Agent[] } }
  return reply.result.agents
}

async function idle(name: string, home: string, env: Env) {
  const locks = machineLocks({ instance: name, root: defaultLocksRoot(env, home) })
  if ((await activeRuns(name, stateDir(name, env, home), locks)).length) throw new Error(`Active run in ${name}; retry when it ends`)
}

async function plan(old: InstallConfig, name: string, home: string, env: Env, run: Command) {
  const { folder } = old
  const list = await readInstanceList(home, env)
  if (!list.instances.some(entry => entry.name === old.name && entry.folder === resolve(folder) && entry.session === old.session)) throw new Error('Instance registration differs from config')
  if (list.instances.some(entry => entry.name === name)) throw new Error(`Already registered: ${name}`)
  await idle(old.name, home, env)
  const data = (key: string) => join(home, '.local/share/positronic', key)
  const state = stateDir(old.name, env, home)
  if (await info(join(state, 'release-pending.json'))) throw new Error('Finish the pending release first')
  const moves: Move[] = []
  for (const move of [{ from: state, to: stateDir(name, env, home) }, { from: data(old.name), to: data(name) }]) {
    await vacant(move.to)
    const source = await info(move.from)
    if (source && !source.isDirectory()) throw new Error(`Expected directory: ${move.from}`)
    if (source) moves.push(move)
  }
  const next = validateConfig({ ...old, name })
  if (old.runtime && ownedByInstance(old.runtime, home, old.name)) next.runtime = join(data(name), relative(data(old.name), old.runtime))
  validateConfig(next)
  const { target } = await releaseLinkTarget(home)
  const link = target && ownedByInstance(target, home, old.name) ? join(home, '.local/bin/positronic') : undefined
  const skills: Move[] = []
  for (const root of await skillFolders(old, home, env)) {
    for (const skill of [(key: string) => namesFor(key).askingSkillName, rolesSkillName]) {
      const move = { from: join(root, skill(old.name)), to: join(root, skill(name)) }
      await vacant(move.to)
      skills.push(move)
    }
  }
  const current = agents(old, run)
  const panes = ['chatPane', 'runPane'].map(key => {
    const from = key === 'chatPane' ? old.name : namesFor(old.name).runPane
    const to = key === 'chatPane' ? name : namesFor(name).runPane
    if (current.some(agent => agent.name === to)) throw new Error(`Pane already taken: ${to}`)
    const pane = current.find(agent => agent.name === from)
    if (!pane || (pane.cwd && resolve(pane.cwd) !== resolve(folder))) throw new Error(`Start the instance first: missing or conflicting pane ${from}`)
    return { from, to, id: pane.pane_id ?? from }
  })
  const platform = process.platform
  if (platform !== 'darwin' && platform !== 'linux') throw new Error('Scheduler supports macOS and Linux')
  const directory = jobDirectory(home, platform)
  const jobs: Move[] = []
  const recall = recallPlan(old, home)?.label
  for (const file of await readdir(directory)) {
    if (!/\.(timer|service|plist)$/.test(file)) continue
    if (file.startsWith(jobPrefix(next))) throw new Error(`Job already taken: ${file}`)
    const indexing = recall && file.startsWith(`${recall}.`)
    if (!indexing && !file.startsWith(jobPrefix(old))) continue
    const from = join(directory, file)
    const body = await readText(from) ?? ''
    if (!indexing && !positronicLaneJob(file, body)) continue
    if (!file.endsWith('.timer') && !jobUsesFolder(body, folder)) throw new Error(`Conflicting job: ${file}`)
    jobs.push({ from, to: join(directory, file.replace(jobPrefix(old), jobPrefix(next))) })
  }
  const files = ['positronic.config.json', 'CAPABILITIES.md', 'CAPABILITIES.json'].map(file => join(folder, file))
  const changes = [`Rename ${old.name} -> ${name} in session ${old.session}`, ...files,
    ...(next.runtime ? [next.runtime] : []),
    join(stateDir('machine', env, home), 'instances.json'), ...link ? [link] : [],
    ...[...moves, ...skills, ...panes, ...jobs].map(move => `${move.from} -> ${move.to}`)]
  return { next, moves, skills, panes, jobs, link, files, changes }
}

export async function renameCommand(argv: string[], home = homedir(), env: Env = process.env, run: Command = command): Promise<Result> {
  try {
    const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { folder: { type: 'string' }, check: { type: 'boolean' } } })
    const name = positionals[0]
    if (!values.folder || positionals.length !== 1 || !values.check) throw new Error('usage: positronic rename <new-name> --folder <folder> --check')
    if (!isInstanceName(name) || name === 'machine') throw new Error('Invalid instance name')
    const old = await readConfig(values.folder)
    if (old.name === 'machine') throw new Error('Reserved machine state directory')
    const preview = await plan(old, name, home, env, run)
    return { code: 0, stdout: preview.changes.join('\n') + '\n', stderr: '' }
  } catch (error) {
    return { code: 1, stdout: '', stderr: String(error) + '\n' }
  }
}
