import { createHash, randomUUID } from 'node:crypto'
import { cp, stat, lstat, readdir, readlink, rm, mkdir, rmdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { defaultLocksRoot, holderIsDead, machineLocks, systemProbe } from '@positronic/locks'
import { createFile, herdrSession, readText, replaceFile, replaceSymlink, repository, runHerdr } from '@positronic/runtime'
import { renderAskingSkill, isEarlierAskingSkill } from '../../../packages/deciding/src/ask-route.js'
import { isInstanceName, namesFor } from '../../../packages/deciding/src/names.js'
import { rolesSkillName, renderRolesSkill } from '../../../packages/deciding/src/roles.js'
import { moveDirectory } from '../../../packages/runtime/src/files.js'
import { instanceClaimResource, instanceMoveTarget } from '../../daemon/src/claim.js'
import { activeRuns } from './active-run.js'
import { writeCapabilities } from './capabilities.js'
import { startChat } from './chat.js'
import { command } from './command.js'
import type { Command } from './command.js'
import { validateConfig } from './config-validation.js'
import { stateDir } from './control.js'
import type { Env, Result } from './control.js'
import { refuseIfFenced } from './cutover-marker.js'
import { readConfig, writeConfig } from './install-config.js'
import type { InstallConfig } from './install-config.js'
import { readInstanceList } from './instance-list.js'
import { recallJobFiles, recallPlan } from './recall-index.js'
import { ownedByInstance, releaseLinkTarget } from './release-link.js'
import { rootOf } from './release-pin.js'
import { repairCommand } from './repair-command.js'
import { startRunPane } from './run-pane.js'
import { jobProgram, jobVariable } from './schedule-parse.js'
import { jobDirectory, jobFiles, jobPrefix, jobUsesFolder } from './scheduler-files.js'
import { legacyJobActive, legacyJobRunning, positronicLaneJob, removeLaneJobs } from './scheduler.js'
import { skillFolders } from './skills.js'

const info = (path: string) => lstat(path).catch((error: NodeJS.ErrnoException) => {
  if (error.code === 'ENOENT') return null
  throw error
})

async function vacant(path: string) {
  if (await info(path)) throw new Error(`Already taken: ${path}`)
}

type Move = { from: string; to: string }
type Agent = { name: string; pane_id?: string; cwd?: string; agent_status?: string; interactive_ready?: boolean }

function agents(config: InstallConfig, run: Command): Agent[] {
  const reply = JSON.parse(runHerdr(run, herdrSession(config), 'agent', 'list')) as { result: { agents: Agent[] } }
  return reply.result.agents
}

async function idle(name: string, home: string, env: Env) {
  const locks = machineLocks({ instance: name, root: defaultLocksRoot(env, home) })
  const held = [
    ...await locks.holders(instanceMoveTarget(name)),
    ...await locks.holders({ kind: 'resource', resource: instanceClaimResource(name) }),
  ]
  if (held.some(record => !holderIsDead(record, systemProbe))) throw new Error(`Active run in ${name}; retry when it ends`)
  if ((await activeRuns(name, stateDir(name, env, home), locks)).length) throw new Error(`Active run in ${name}; retry when it ends`)
}

async function plan(old: InstallConfig, name: string, home: string, env: Env, run: Command) {
  const { folder } = old
  const list = await readInstanceList(home, env)
  if (!list.instances.some(entry => entry.name === old.name && entry.folder === resolve(folder) && entry.session === old.session)) throw new Error('Instance registration differs from config')
  if (list.instances.some(entry => entry.name === name)) throw new Error(`Already registered: ${name}`)
  await idle(old.name, home, env)
  await idle(name, home, env)
  for (const key of [old.name, name]) await refuseIfFenced(key, env, home, 'rename')
  const data = (key: string) => join(home, '.local/share/positronic', key)
  const state = stateDir(old.name, env, home)
  if (await info(join(state, 'release-pending.json'))) throw new Error('Finish the pending release first')
  const moves: Move[] = []
  for (const move of [{ from: state, to: stateDir(name, env, home) }, { from: data(old.name), to: data(name) }]) {
    await vacant(move.to)
    const source = await info(move.from)
    if (source && !source.isDirectory()) throw new Error(`Expected directory: ${move.from}`)
    if (source && !moves.some(item => item.from === move.from)) moves.push(move)
  }
  if (moves.some(move => folder === move.from || folder.startsWith(move.from + '/'))) throw new Error('Cannot move an instance folder inside the state or release tree')
  const next = validateConfig({ ...old, name })
  if (typeof next.recall === 'object' && next.recall.memex.label?.startsWith(jobPrefix(old))) {
    next.recall = { memex: { ...next.recall.memex, label: next.recall.memex.label.replace(jobPrefix(old), jobPrefix(next)) } }
  }
  if (old.runtime && ownedByInstance(old.runtime, home, old.name)) next.runtime = join(data(name), relative(data(old.name), old.runtime))
  validateConfig(next)
  const { target } = await releaseLinkTarget(home)
  const link = target && ownedByInstance(target, home, old.name) ? join(home, '.local/bin/positronic') : undefined
  if (!old.runtime || !next.runtime || !(await info(old.runtime))?.isFile()) throw new Error('Install the runtime with upgrade --apply first')
  const targetText = link && await readlink(link)
  const bridge = link && target && moves.some(move => move.from === data(old.name))
    ? join(dirname(data(old.name)), `.rename-${randomUUID()}`, 'bin', basename(target))
    : undefined
  const skills = await planSkills(old, next, home, env)
  const current = agents(old, run)
  const panes = (['chatPane', 'runPane'] as const).map(key => {
    const from = namesFor(old.name)[key]
    const to = namesFor(name)[key]
    if (current.some(agent => agent.name === to)) throw new Error(`Pane already taken: ${to}`)
    const pane = current.find(agent => agent.name === from)
    if (!pane?.pane_id || !pane.cwd || resolve(pane.cwd) !== resolve(folder)) throw new Error(`Start the instance first: missing or conflicting pane ${from}`)
    if (pane.agent_status && !['idle', 'done'].includes(pane.agent_status)) throw new Error(`Wait for idle pane ${from}`)
    return { from, to, id: pane.pane_id, replacement: '' }
  })
  const workspaces = JSON.parse(runHerdr(run, herdrSession(old), 'workspace', 'list')) as { result: { workspaces?: { label: string }[] } }
  if (workspaces.result.workspaces?.some(workspace => panes.some(pane => pane.to === workspace.label))) throw new Error('Workspace already taken')
  const jobs = await planJobs(old, next, home, run)
  const files = await Promise.all(['positronic.config.json', 'CAPABILITIES.md', 'CAPABILITIES.json'].map(async file => {
    const path = join(folder, file)
    if ((await info(path))?.isSymbolicLink()) throw new Error(`Refusing linked file: ${path}`)
    return { path, body: await readText(path) }
  }))
  const registry = join(stateDir('machine', env, home), 'instances.json')
  const updated = { instances: list.instances.map(entry => ({
    ...entry,
    ...(entry.name === old.name ? { name, chatRole: name } : {}),
    asks: { from: entry.asks.from.map(sender => sender === old.name ? name : sender) },
  })) }
  const changes = [`Rename ${old.name} -> ${name} in session ${old.session}`, ...files.map(file => file.path),
    next.runtime, registry, ...list.instances.filter(entry => entry.asks.from.includes(old.name)).map(entry => `Update ${entry.name} asks.from`),
    ...(link ? [link] : []), ...moves.map(move => `${move.from} -> ${move.to}`),
    ...panes.map(pane => `Start fresh pane ${pane.to} and close ${pane.from}`)]
  for (const skill of skills) changes.push(skill.body ? `${skill.from} -> ${skill.to}` : `Keep local files at ${skill.from}, install ${skill.to}`)
  for (const job of jobs) changes.push(`${job.from} -> ${job.to}${job.active ? ' (reload)' : ''}`)
  return { old, next, moves, skills, panes, jobs, link, target: targetText, bridge, files, changes, registry, list, updated }
}

type Plan = Awaited<ReturnType<typeof plan>>
const digest = (text: string) => createHash('sha256').update(text).digest('hex') + '\n'

// Only the two generated files belong to us. Keep local additions and edited skills.
async function planSkills(old: InstallConfig, next: InstallConfig, home: string, env: Env) {
  const skills = []
  for (const root of await skillFolders(old, home, env)) {
    for (const [template, skill, render] of [
      ['asking-instance', (key: string) => namesFor(key).askingSkillName, renderAskingSkill],
      ['roles-instance', rolesSkillName, renderRolesSkill],
    ] as const) {
      const from = join(root, skill(old.name))
      const to = join(root, skill(next.name))
      await vacant(to)
      const source = await readText(join(rootOf(old.runtime!), 'skills', template, 'SKILL.md'))
      if (!source) throw new Error(`Missing skill template: ${template}`)
      const linked = (await info(from))?.isSymbolicLink() || (await info(join(from, 'SKILL.md')))?.isSymbolicLink()
        || (await info(join(from, '.shipped-sha256')))?.isSymbolicLink()
      const body = linked ? null : await readText(join(from, 'SKILL.md'))
      const mark = linked ? null : await readText(join(from, '.shipped-sha256'))
      const owned = body !== null && body.includes(`Read ${old.folder}/CAPABILITIES.md for`)
        && (mark === digest(body) || (template === 'asking-instance' && isEarlierAskingSkill(body, old)))
        && (await info(from))?.isDirectory() && (await info(join(from, 'SKILL.md')))?.isFile()
      skills.push({ from, to, draft: join(root, `.rename-${randomUUID()}`), body: owned ? body : null, mark, rendered: render(source, next) })
    }
  }
  return skills
}

const uid = String(process.getuid?.() ?? 0)
const platform = () => {
  if (process.platform !== 'darwin' && process.platform !== 'linux') throw new Error('Scheduler supports macOS and Linux')
  return process.platform
}

// Keep the installed Node and tool search path, even from a different interactive shell.
async function planJobs(old: InstallConfig, next: InstallConfig, home: string, run: Command) {
  const os = platform()
  const directory = jobDirectory(home, os)
  const files: string[] = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  const jobs = []
  const recall = recallPlan(old, home)?.label
  const nextRecall = recallPlan(next, home)?.label
  const units = (label: string) => os === 'darwin' ? [`${label}.plist`] : [`${label}.timer`, `${label}.service`]
  const present = (file: string) => files.includes(file) || legacyJobActive(file, os, run, uid)
  for (const label of [...next.lanes.map(lane => jobPrefix(next) + lane.name), namesFor(next.name).recallIndexJobLabel, nextRecall]) {
    if (label && label !== recall && units(label).some(present)) throw new Error(`Job already taken: ${label}`)
  }
  for (const lane of old.lanes.filter(lane => !lane.on)) {
    const label = jobPrefix(old) + lane.name
    if (units(label).some(present)) throw new Error(`Stale job: ${label}. Run ${repairCommand(old, 'schedule')} first`)
  }
  const defaultRecall = namesFor(old.name).recallIndexJobLabel
  if (defaultRecall !== recall && !old.lanes.some(lane => jobPrefix(old) + lane.name === defaultRecall) && units(defaultRecall).some(present)) throw new Error(`Stale recall job: ${defaultRecall}. Repair recall before renaming`)
  if (recall && units(recall).some(present)) {
    for (const file of units(recall)) {
      if (!files.includes(file)) throw new Error(`Missing recall job: ${file}. Repair recall before renaming`)
    }
  }
  for (const file of files) {
    if (!/\.(timer|service|plist)$/.test(file)) continue
    if (file.startsWith(jobPrefix(next))) throw new Error(`Job already taken: ${file}`)
    const label = file.slice(0, file.lastIndexOf('.'))
    const indexing = label === recall
    if (!indexing && !file.startsWith(jobPrefix(old))) continue
    const from = join(directory, file)
    if (!(await info(from))?.isFile()) throw new Error(`Conflicting job: ${file}`)
    const body = await readText(from) ?? ''
    if (!indexing && !positronicLaneJob(file, body)) continue
    const program = file.replace(/\.timer$/, '.service')
    const text = await readText(join(directory, program)) ?? ''
    if (indexing && !(text.includes('<string>recall</string><string>index</string>') || text.includes('"recall" "index"'))) throw new Error(`Conflicting recall job: ${file}`)
    const node = jobProgram(program, text)
    if (!node || !jobUsesFolder(text, old.folder)) throw new Error(`Conflicting job: ${file}`)
    const lane = old.lanes.find(item => jobPrefix(old) + item.name === label && item.on)
    if (!lane && !indexing) throw new Error(`Stale job: ${file}. Run ${repairCommand(old, 'schedule')} first`)
    const to = join(directory, file.replace(label, indexing ? recallPlan(next, home)!.label : jobPrefix(next) + lane!.name))
    const path = jobVariable(program, text, 'PATH')?.replaceAll(dirname(old.runtime!), dirname(next.runtime!))
    const rendered = indexing ? recallJobFiles(next, home, os, node, next.runtime!)[to]
      : jobFiles(next, lane!, node, next.runtime!, os, path)[basename(to)]
    if (!rendered) throw new Error(`Unexpected scheduler file: ${file}`)
    if (from !== to && legacyJobActive(basename(to), os, run, uid)) throw new Error(`Job already taken: ${to}`)
    const active = !file.endsWith('.service') && legacyJobActive(file, os, run, uid)
    jobs.push({ from, to, body, rendered, active })
  }
  for (const lane of old.lanes.filter(lane => lane.on)) {
    for (const file of Object.keys(jobFiles(old, lane, '', '', os))) {
      if (!jobs.some(job => basename(job.from) === file)) throw new Error(`Missing lane job: ${file}. Run ${repairCommand(old, 'schedule')} first`)
    }
  }
  return jobs.sort((a, b) => Number(a.from.endsWith('.service')) - Number(b.from.endsWith('.service')))
}

async function stopJobs(p: Plan, side: keyof Move, run: Command) {
  const files = p.jobs.map(job => basename(job[side]))
  if (!files.length) return
  const remaining = await removeLaneJobs(files, dirname(p.jobs[0]![side]), platform(), run, uid)
  for (const file of files) {
    if (legacyJobActive(file, platform(), run, uid)) remaining.push(file)
  }
  if (remaining.length) throw new Error(`Could not remove jobs: ${remaining.join(', ')}`)
}

async function loadJobs(p: Plan, side: keyof Move, run: Command) {
  for (const job of p.jobs) await replaceFile(job[side], side === 'from' ? job.body : job.rendered)
  if (p.jobs.length && platform() === 'linux') run('systemctl', ['--user', 'daemon-reload'])
  for (const job of p.jobs) {
    if (!job.active) continue
    if (platform() === 'linux') run('systemctl', ['--user', 'enable', '--now', basename(job[side])])
    else if (side === 'to' || !legacyJobActive(basename(job[side]), 'darwin', run, uid)) run('launchctl', ['bootstrap', `gui/${uid}`, job[side]])
    if (!legacyJobRunning(basename(job[side]), platform(), run, uid)) throw new Error(`Job did not load: ${job[side]}`)
  }
}

async function removeSkill(path: string) {
  for (const file of ['SKILL.md', '.shipped-sha256']) await rm(join(path, file), { force: true })
  await rmdir(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOTEMPTY' && error.code !== 'ENOENT') throw error
  })
}

async function putSkill(path: string, body: string, mark: string | null) {
  await mkdir(path, { recursive: true })
  await replaceFile(join(path, 'SKILL.md'), body)
  if (mark !== null) await replaceFile(join(path, '.shipped-sha256'), mark)
}

// Renaming an agent in place would leave its instance, PATH and runtime
// environment pointing at the old installation for the lifetime of the pane.
async function startPanes(config: InstallConfig, home: string, run: Command) {
  const current = agents(config, run)
  const names = namesFor(config.name)
  if (!current.some(agent => agent.name === names.chatPane)) {
    await startChat(config, run, async () => { throw new Error('Lost the instance session') }, undefined, home)
  }
  if (!current.some(agent => agent.name === names.runPane)) await startRunPane(config, run, home)
  for (const name of [names.chatPane, names.runPane]) {
    const response = JSON.parse(runHerdr(run, herdrSession(config), 'agent', 'get', name)) as { result: { agent: Agent } }
    const agent = response.result.agent
    if (agent.name !== name || !agent.interactive_ready || agent.agent_status === 'blocked') throw new Error(`Pane is not ready: ${name}`)
  }
}

function closePanes(p: Plan, run: Command, side: keyof Move) {
  const current = agents(p.old, run)
  for (const pane of p.panes) {
    const agent = current.find(item => item.name === pane[side])
    if (!agent) {
      // A workspace can exist even if starting its agent failed.
      if (side === 'to' && pane.replacement) {
        const listed = JSON.parse(runHerdr(run, herdrSession(p.old), 'pane', 'list')) as { result: { panes?: { pane_id: string }[] } }
        if (listed.result.panes?.some(item => item.pane_id === pane.replacement) && !current.some(item => item.pane_id === pane.replacement)) {
          runHerdr(run, herdrSession(p.old), 'pane', 'close', pane.replacement)
        }
      }
      continue
    }
    const expected = side === 'from' ? pane.id : pane.replacement
    if (!agent.pane_id || (expected && agent.pane_id !== expected) ||
        (agent.cwd && resolve(agent.cwd) !== resolve(p.old.folder)) ||
        (agent.agent_status && !['idle', 'done'].includes(agent.agent_status))) {
      throw new Error(`Refusing to close busy or changed pane ${agent.name}`)
    }
    runHerdr(run, herdrSession(p.old), 'pane', 'close', agent.pane_id)
  }
}

const registry = repository('instanceList')

async function updateLink(p: Plan, expected: readonly (string | undefined)[], target: string) {
  if (!p.link || !(await info(p.link))?.isSymbolicLink()) return
  const current = await readlink(p.link)
  if (current !== target && expected.some(value => value !== undefined && value === current)) await replaceSymlink(p.link, target)
}

async function stageRecoveryCommand(p: Plan) {
  if (!p.link || !p.target || !p.bridge) return
  const target = resolve(dirname(p.link), p.target)
  const root = rootOf(target)
  const bridgeRoot = rootOf(p.bridge)
  await vacant(bridgeRoot)
  await cp(root, bridgeRoot, { recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true })
  if (!(await stat(p.bridge)).isFile()) throw new Error('Recovery command was not staged')
  await updateLink(p, [p.target], p.bridge)
}

async function removeBridge(p: Plan) {
  if (p.bridge) await rm(rootOf(p.bridge), { recursive: true, force: true })
}

async function undoSkill(skill: Plan['skills'][number]) {
  const bodyPath = join(skill.to, 'SKILL.md')
  const markPath = join(skill.to, '.shipped-sha256')
  if (skill.draft) await rm(skill.draft, { recursive: true, force: true })
  if ((await info(skill.to))?.isDirectory() &&
      (await info(bodyPath))?.isFile() && (await info(markPath))?.isFile() &&
      await readText(bodyPath) === skill.rendered && await readText(markPath) === digest(skill.rendered)) {
    await removeSkill(skill.to)
  }
  if (skill.body === null) return
  await mkdir(skill.from, { recursive: true })
  if (!(await info(skill.from))?.isDirectory()) return
  const source = join(skill.from, 'SKILL.md')
  if (await createFile(source, skill.body) || ((await info(source))?.isFile() && await readText(source) === skill.body)) {
    if (skill.mark !== null) await createFile(join(skill.from, '.shipped-sha256'), skill.mark)
  }
}

// The journal lives outside both trees. Replaying the inverse also handles a kill
// between a rename and the next write, including a partly loaded set of timers.
async function rollback(p: Plan, home: string, run: Command, journal: string, loading: boolean) {
  if (loading) await stopJobs(p, 'to', run)
  if (p.bridge && (await info(p.bridge))?.isFile()) await updateLink(p, [p.next.runtime], p.bridge)
  for (const { from, to } of p.moves) {
    if (await info(to)) {
      await vacant(from)
      await moveDirectory(to, from)
    }
  }
  if (p.target) await updateLink(p, [p.bridge, p.next.runtime], p.target)
  for (const { path, body } of p.files) {
    if (await readText(path) === body) continue
    if (body === null) await rm(path, { force: true })
    else await replaceFile(path, body)
  }
  for (const skill of p.skills) await undoSkill(skill)
  // Other instances may have registered since a crash. Reverse only entries
  // this command changed and only while they still match what it wrote.
  const current = await registry.read(p.registry)
  if (!current) throw new Error('Missing machine instance list')
  const instances = current.instances.map(entry => {
    const index = p.updated.instances.findIndex(updated => updated.name === entry.name && updated.folder === entry.folder)
    if (index < 0 || JSON.stringify(entry) !== JSON.stringify(p.updated.instances[index])) return entry
    return p.list.instances[index]!
  })
  if (!instances.some(entry => entry.name === p.old.name && entry.folder === p.old.folder)) throw new Error('Instance registration changed during recovery')
  if (JSON.stringify(instances) !== JSON.stringify(current.instances)) await registry.write(p.registry, { instances })
  closePanes(p, run, 'to')
  await startPanes(p.old, home, run)
  await loadJobs(p, 'from', run)
  await removeBridge(p)
  await rm(journal)
}

async function apply(p: Plan, home: string, env: Env, run: Command, journal: string) {
  let loading = false
  await replaceFile(journal, JSON.stringify({ p, loading }))
  try {
    await stopJobs(p, 'from', run)
    // Older runtimes may still use only the per-run claim.
    const locks = machineLocks({ instance: p.old.name, root: defaultLocksRoot(env, home) })
    if ((await activeRuns(p.old.name, stateDir(p.old.name, env, home), locks)).length) throw new Error('Active run started during rename')
    await stageRecoveryCommand(p)
    for (const { from, to } of p.moves) {
      await vacant(to)
      await moveDirectory(from, to)
    }
    await updateLink(p, [p.bridge, p.target], p.next.runtime!)
    await writeConfig(p.next)
    const saved = await readConfig(p.next.folder)
    if (saved.name !== p.next.name || saved.runtime !== p.next.runtime) throw new Error('Rename config readback failed')
    for (const skill of p.skills) {
      await mkdir(dirname(skill.draft), { recursive: true })
      await mkdir(skill.draft)
      await putSkill(skill.draft, skill.rendered, digest(skill.rendered))
      await vacant(skill.to)
      await moveDirectory(skill.draft, skill.to)
      if (skill.body !== null) await removeSkill(skill.from)
    }
    await writeCapabilities(saved, home, env)
    await registry.write(p.registry, p.updated)
    const launch: Command = (tool, args, cwd, variables) => {
      const response = run(tool, args, cwd, variables)
      if (args[2] === 'workspace' && args[3] === 'create') {
        const pane = p.panes.find(entry => entry.to === args[args.indexOf('--label') + 1])
        const created = JSON.parse(response) as { result: { root_pane: { pane_id: string } } }
        if (pane) pane.replacement = created.result.root_pane.pane_id
      }
      return response
    }
    await startPanes(saved, home, launch)
    loading = true
    await replaceFile(journal, JSON.stringify({ p, loading }))
    await loadJobs(p, 'to', run)
    closePanes(p, run, 'from')
    await rm(journal)
  } catch (error) {
    try { await rollback(p, home, run, journal, loading) } catch (failure) {
      throw new Error(`${String(error)}. Rollback incomplete: ${String(failure)}. Repeat rename to restore the installation`)
    }
    throw error
  }
  await removeBridge(p)
}

const success = (lines: string[]): Result => ({ code: 0, stdout: lines.join('\n') + '\n', stderr: '' })

export async function renameCommand(argv: string[], home = homedir(), env: Env = process.env, run: Command = command): Promise<Result> {
  try {
    const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { folder: { type: 'string' }, check: { type: 'boolean' } } })
    const name = positionals[0]
    if (!values.folder || positionals.length !== 1) throw new Error('usage: positronic rename <new-name> --folder <folder> [--check]')
    if (!isInstanceName(name) || name === 'machine') throw new Error('Invalid instance name')
    let old = await readConfig(values.folder)
    const locks = machineLocks({ instance: old.name, root: defaultLocksRoot(env, home) })
    const held = []
    try {
      if (!values.check) {
        const result = await locks.acquire({ kind: 'resource', resource: 'instance-list' })
        if (result.kind === 'busy') throw new Error('Instance list busy; retry rename')
        held.push(result.lock)
        old = await readConfig(values.folder)
      }
      if (old.name === 'machine') throw new Error('Reserved machine state directory')
      const journal = join(stateDir('machine', env, home), 'rename.json')
      const pending = await readText(journal)
      const recovery = pending === null ? null : JSON.parse(pending) as { p: Plan; loading: boolean }
      if (recovery && (recovery.p.old.folder !== old.folder || recovery.p.next.name !== name)) throw new Error('Finish the interrupted rename first')
      if (!recovery && old.name === name) return success([`Already named ${name}`])
      const p = recovery?.p ?? await plan(old, name, home, env, run)
      if (values.check) return success(recovery ? ['Undo interrupted rename, reversing these changes', ...p.changes] : p.changes)
      if (recovery) {
        await idle(p.old.name, home, env)
        await idle(p.next.name, home, env)
      }
      for (const key of [p.old.name, p.next.name]) {
        const gate = await locks.acquire(instanceMoveTarget(key))
        if (gate.kind === 'busy') throw new Error(`Active run in ${key}; retry when it ends`)
        held.push(gate.lock)
        const claim = await locks.acquire({ kind: 'resource', resource: instanceClaimResource(key) })
        if (claim.kind === 'busy') throw new Error(`Active run in ${key}; retry when it ends`)
        held.push(claim.lock)
      }
      if (recovery) {
        await rollback(p, home, run, journal, recovery.loading)
        return success([`Restored ${p.old.name}. Repeat rename to apply the change.`])
      }
      await apply(p, home, env, run, journal)
      return success(p.changes)
    } finally {
      for (const lock of held.reverse()) await lock.release()
    }
  } catch (error) {
    return { code: 1, stdout: '', stderr: String(error) + '\n' }
  }
}
