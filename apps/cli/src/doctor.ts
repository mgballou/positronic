import { access, constants, readdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { argsFor } from '@positronic/deciding'
import { RecordUnreadable, armedDir, clearAbandonedDrafts, herdrCall, herdrSession, readMetadata, repository, runHerdr, scopeRoots } from '@positronic/runtime'
import { harnessRoot, instanceFolder, readConfig, runSettings } from './install-config.js'
import type { InstallConfig } from './install-config.js'
import { laneNight } from './lane-window.js'
import { stateDir } from './control.js'
import type { Env, Result } from './control.js'
import type { Command } from './command.js'
import { command } from './command.js'
import { prerequisites } from './prerequisites.js'
import { askingSkillOk, skillFolders } from './skills.js'
import { releaseRoot } from './install-release.js'
import { instanceHookProblems } from './instance-hooks.js'
import { releaseCheckLock, unfinished } from './release-pin.js'
import { jobDirectory, jobPrefix } from './scheduler-files.js'
import { checkCapabilities } from './capabilities.js'
import { doctorLaneJobFix, doctorLaneState } from './doctor-lane-state.js'
import { repairCommand as doctorCommand } from './repair-command.js'
import type { DoctorLaneState } from './doctor-lane-state.js'
import { namesFor } from '../../../packages/deciding/src/names.js'
import { checkAccounts, readAccount } from './accounts.js'
import { checkHosts } from './hosts.js'
import { checkInstanceList } from './instance-list.js'
import { lanesWithoutOwnSpend } from './lane-spend.js'
import { checkLaneJob, checkLaneRelease } from './lane-job-check.js'
import { laneJobNames, positronicLaneJob } from './scheduler.js'
import { instanceOfTarget, ownedByInstance, releaseLinkTarget, sameFile } from './release-link.js'
import { shellQuote } from './chat.js'
import { buildAge, devSource, scratchInstall } from './doctor-build-age.js'
import type { BuildAge, BuildStamp } from './doctor-build-age.js'
import { defaultLocksRoot, holderIsDead, machineLocks, systemProbe } from '../../../packages/locks/src/index.js'
import { runClaimIsLive } from '../../daemon/src/claim.js'
import { committedLogKinds } from './active-run.js'
import { readText } from '@positronic/runtime'

/** A check fails red by throwing; problems it returns print as a warning. A fix given as a function is read after `fn` runs. */
type Check = (name: string, fix: string | (() => string), fn: () => Promise<void | readonly string[]>) => Promise<void>
/** A warning names a problem and its fix without failing doctor; a fix given as a function is read after `fn` runs. */
type Warn = (name: string, fix: string | (() => string), fn: () => Promise<readonly string[]>) => Promise<void>
const insist = (condition: unknown, why: string): void => { if (!condition) throw new Error(why) }

/** Lane jobs start the engine by absolute path, so only the panes and the person need it on PATH. */
async function onPath(name: string, path: string | undefined): Promise<boolean> {
  for (const directory of (path ?? '').split(delimiter).filter(Boolean)) {
    const candidate = join(directory, name)
    try {
      if ((await stat(candidate)).isFile()) { await access(candidate, constants.X_OK); return true }
    } catch { /* not here; keep looking */ }
  }
  return false
}

async function warnLaneJobStates(config: Awaited<ReturnType<typeof readConfig>>, home: string, run: Command, warn: Warn): Promise<void> {
  // A job file says nothing about whether the scheduler will fire it. Warn rather than fail:
  // schedule holds jobs unloaded until the run pane answers, and init needs a green doctor for first wake.
  if (process.platform !== 'darwin' && process.platform !== 'linux') return
  const platform = process.platform
  const files = await readdir(jobDirectory(home, platform)).catch(() => [] as string[])
  const uid = String(process.getuid?.() ?? 0)
  for (const lane of config.lanes.filter(lane => lane.on && files.includes(`${jobPrefix(config)}${lane.name}.${platform === 'darwin' ? 'plist' : 'timer'}`))) {
    let state: DoctorLaneState | undefined
    await warn(`lane job ${lane.name}`, () => state?.fix ?? doctorLaneJobFix(config, lane, platform, undefined, uid), async () => {
      state = doctorLaneState(config, lane, platform, run, uid)
      return state.loaded ? [] : [state.problem]
    })
  }
}

async function warnLegacyHarnessRoots(config: Awaited<ReturnType<typeof readConfig>>, home: string, warn: Warn): Promise<void> {
  await warn('legacy harness roots', 'ordinary panes use each harness home; configure integrations[].configRoots only for a separate account', async () => {
    const harnesses = new Set([config.chat.harness, ...config.tasks.harnesses].filter((harness): harness is 'claude' | 'codex' => harness === 'claude' || harness === 'codex'))
    const missing: string[] = []
    for (const harness of harnesses) {
      const root = config.roots[harness]
      const expected = harnessRoot(config, harness, home)
      if (root === expected) continue
      if ((await readAccount(harness, root)).kind === 'unknown') missing.push(`roots.${harness} points at ${root}, which has no recorded sign-in; ordinary panes ignore it`)
    }
    return missing
  })
}

type PaneAgent = { name?: string; agent?: string; cwd?: string; agent_status?: string; interactive_ready?: boolean; pane_id?: string }

/** The chat pane, with the recovery for each state it can be in: `positronic start` only clears a stopped one. */
async function checkChatPane(config: InstallConfig, run: Command, check: Check): Promise<void> {
  const name = namesFor(config.name).chatPane
  const session = herdrSession(config)
  const attach = `run herdr session attach ${session}`
  const start = doctorCommand(config, 'start')
  const again = `run ${doctorCommand(config, 'doctor')} again`
  const unanswered = 'chat has not answered in its session'
  let fix = `run ${start}`
  await check('chat', () => fix, async () => {
    let agent: PaneAgent | undefined
    try { agent = (JSON.parse(runHerdr(run, session, 'agent', 'get', name)) as { result?: { agent?: PaneAgent } }).result?.agent } catch { /* herdr has no such pane */ }
    if (agent?.name !== name) throw new Error(`${unanswered}: no chat pane is running`)
    if (agent.agent_status === 'blocked') {
      fix = `${attach}, answer the prompt in the ${name} pane, then ${again}`
      throw new Error(`${unanswered}: the pane is blocked`)
    }
    if (agent.interactive_ready !== true && agent.agent_status !== 'working') {
      fix = `wait a minute, then ${again}; if it stays, ${attach} and finish the prompt in the ${name} pane`
      throw new Error(`${unanswered}: the pane is still starting (agent status ${agent.agent_status ?? 'unknown'})`)
    }
    const close = agent.pane_id ? herdrCall(session, 'pane', 'close', agent.pane_id) : undefined
    fix = `${close ? `run ${close.program} ${close.args.join(' ')}` : `${attach}, close the ${name} pane`}, then ${start}`
    insist(agent.agent === config.chat.harness && agent.cwd && await realpath(agent.cwd) === await realpath(config.folder), 'chat harness or folder differs from config')
  })
}

async function checkRunPane(config: Awaited<ReturnType<typeof readConfig>>, run: Command): Promise<readonly string[]> {
  const runPane = namesFor(config.name).runPane
  const response = JSON.parse(runHerdr(run, herdrSession(config), 'agent', 'get', runPane)) as { result?: { agent?: { name?: string; agent?: string; cwd?: string; agent_status?: string; interactive_ready?: boolean } } }
  const agent = response.result?.agent
  insist(agent?.name === runPane && (agent.interactive_ready === true || agent.agent_status === 'working') && agent.agent_status !== 'blocked', 'run pane has not answered in its session')
  insist(agent?.agent === 'claude' && agent.cwd && await realpath(agent.cwd) === await realpath(config.folder), 'run harness or folder differs from config')
  return []
}

/** The mode an agy launch passes, which overrides the one its settings file saves. */
const agyLaunchMode = (): string | undefined => {
  const args = argsFor('agy', {})
  const at = args.lastIndexOf('--mode')
  return at === -1 ? undefined : args[at + 1]
}

async function checkAgyLaunchMode(config: InstallConfig, check: Check): Promise<void> {
  const hasAgyPool = config.chat.harness === 'agy' || config.tasks.harnesses.includes('agy')
  const hasAgyRoute = Object.values(config.taskAgents?.byClass ?? {}).flat().some((entry) => {
    const entries = Array.isArray(entry) ? entry : [entry]
    return entries.some((candidate) => candidate.kind === 'agy')
  }) || config.taskAgents?.default.kind === 'agy'
  if (!hasAgyPool && !hasAgyRoute) return
  await check('agy launch mode', 'upgrade Positronic to a build that launches agy with --mode auto', async () => {
    insist(agyLaunchMode() === 'auto', 'Positronic must launch agy with --mode auto')
  })
}

async function checkAgySavedMode(config: InstallConfig, home: string, check: Check): Promise<void> {
  const hasAgyPool = config.chat.harness === 'agy' || config.tasks.harnesses.includes('agy')
  const hasAgyRoute = Object.values(config.taskAgents?.byClass ?? {}).flat().some((entry) => {
    const entries = Array.isArray(entry) ? entry : [entry]
    return entries.some((candidate) => candidate.kind === 'agy')
  }) || config.taskAgents?.default.kind === 'agy'
  if (!hasAgyPool && !hasAgyRoute) return
  // The settings file is named from `~`, so the line says the same on every machine.
  const shown = '~/.gemini/antigravity-cli/settings.json'
  const then = `, then run ${doctorCommand(config, 'doctor')} again`
  let fix = `set "agentMode": "auto" in ${shown}${then}`
  await check('agy automatic mode', () => fix, async () => {
    const raw = await readMetadata([home], join(home, '.gemini', 'antigravity-cli', 'settings.json')).catch(() => {
      fix = `make ${shown} a readable file inside your home folder, with "agentMode": "auto"${then}`
      throw new Error(`${shown} cannot be read`)
    })
    if (raw === null) {
      fix = `create ${shown} holding {"agentMode": "auto"}${then}`
      throw new Error(`${shown} is missing`)
    }
    let settings: unknown
    try { settings = JSON.parse(raw) } catch {
      fix = `repair the JSON in ${shown}, with "agentMode": "auto" in its top object${then}`
      throw new Error(`${shown} is not valid JSON`)
    }
    insist(typeof settings === 'object' && settings !== null && !Array.isArray(settings), `${shown} must set agentMode to auto`)
    // An empty or different saved mode is the person's choice while the launch passes its own.
    insist(agyLaunchMode() === 'auto' || (settings as Record<string, unknown>)['agentMode'] === 'auto', `${shown} must set agentMode to auto`)
  })
}

/** The installed runtime's provenance stamp, then, for a development build, its age. */
async function checkStamp(config: Awaited<ReturnType<typeof readConfig>>, env: Env, run: Command, check: Check): Promise<void> {
  let built: BuildStamp | undefined
  await check('stamp', `use a clean tagged release to upgrade this folder, or for a clean untagged build run POSITRONIC_ALLOW_DEV_BUILD=1 ${doctorCommand(config, 'doctor')}`, async () => {
    const runtime = config.runtime
    if (!runtime) throw new Error('missing runtime')
    const candidates = [resolve(dirname(runtime), '..'), dirname(runtime)]
    let text: string | null = null
    for (const dir of candidates) {
      try {
        text = await readMetadata([dir], join(dir, 'package.json'))
        if (text !== null) break
      } catch {
        // continue
      }
    }
    if (text === null) throw new Error('missing runtime package.json')
    const manifest = JSON.parse(text) as { stamp?: { commit?: string; branch?: string; dirty?: boolean; tag?: string | null } }
    const stamp = manifest.stamp
    if (!stamp || typeof stamp !== 'object') throw new Error('missing stamp')
    if (typeof stamp.commit !== 'string' || !/^[0-9a-f]{40}$/i.test(stamp.commit) ||
      typeof stamp.branch !== 'string' || !stamp.branch.trim() || typeof stamp.dirty !== 'boolean' ||
      (stamp.tag !== null && (typeof stamp.tag !== 'string' || !stamp.tag.trim()))) throw new Error('invalid stamp')
    if (stamp.dirty) throw new Error('dirty runtime build')
    const allowed = env['POSITRONIC_ALLOW_DEV_BUILD'] === '1' || env['POSITRONIC_ALLOW_DEV_BUILD'] === 'true' || Boolean(env['DEVELOPMENT_SKELETON']) || Boolean(env['POSITRONIC_TEST_INSTANCE'])
    if (!stamp.tag && !allowed) throw new Error('untagged development build; set POSITRONIC_ALLOW_DEV_BUILD=1 to allow')
    built = { commit: stamp.commit, branch: stamp.branch, dirty: stamp.dirty, tag: stamp.tag ?? null }
  })
  // A development build must be current main; a release or a scratch install has no age to check.
  const stamped = built
  if (!stamped || stamped.tag || scratchInstall(env)) return
  let age: BuildAge | undefined
  await check('build age', () => age?.fix ?? '', async () => {
    age = buildAge(stamped, devSource(env), env, run, doctorCommand(config, 'doctor'), config.folder)
    if (age.refusal) throw new Error(age.refusal)
  })
}

/**
 * Armed overrides no run will take: a file that cannot be read, a lane the config no longer has, or a
 * night that has gone. A claim passes over these without failing, so this is where a person hears of them.
 */
async function armingProblems(config: InstallConfig, home: string, env: Env): Promise<readonly string[]> {
  const dir = armedDir(stateDir(config.name, env, home))
  const names = await readdir(dir).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  })
  const problems: string[] = []
  for (const name of names.filter(name => name.startsWith('override-week-') && name.endsWith('.json')).sort()) {
    const path = join(dir, name)
    try {
      const record = await repository('armedOverride').read(path)
      if (record === null) continue
      const lane = config.lanes.find(lane => lane.name === record.lane)
      if (!lane) problems.push(`stale ${path}: no lane ${record.lane}`)
      else if (record.night !== null && record.night < laneNight(lane, config.lanes, new Date())) problems.push(`stale ${path}: the night of ${record.night} has gone`)
    } catch (error) {
      if (!(error instanceof RecordUnreadable)) throw error
      problems.push(`unreadable ${path}`)
    }
  }
  return problems
}

/**
 * `~/.local/bin/positronic`. Red only when `upgrade` would repoint it, by the same ownership rule; a file
 * or another instance's link is the person's, and one command path serves both. The fix sets the link
 * itself: a person who went back to an old release has one whose `upgrade` never moves it.
 */
async function checkReleaseLink(config: InstallConfig, home: string, repoint: string, check: Check): Promise<void> {
  let fix = repoint
  const leftAlone = (what: string, next: string): string[] => {
    fix = next
    return [`~/.local/bin/positronic ${what}`]
  }
  const unlessMeant = (why: string): string => `nothing to do if you ${why}; otherwise remove ~/.local/bin/positronic`
  await check('release link', () => fix, async () => {
    const link = await releaseLinkTarget(home)
    if (link.kind === 'absent') return []
    if (link.kind === 'regular-file') return leftAlone('is a regular file, so upgrade leaves it alone', unlessMeant('put it there'))
    const target = link.target!
    if (config.runtime !== undefined && await sameFile(target, config.runtime)) return []
    if (!ownedByInstance(target, home, config.name)) {
      if (!await stat(target).catch(() => undefined)) return leftAlone(`points to ${target}, which does not exist`, 'remove ~/.local/bin/positronic')
      const other = instanceOfTarget(target, home)
      if (other !== undefined) return leftAlone(`points into instance ${other}'s releases; one command serves every instance, so upgrade leaves it alone`, 'nothing to do while you use that instance')
      return leftAlone(`points to ${target}, outside this instance's releases, so upgrade leaves it alone`, unlessMeant('meant it'))
    }
    throw new Error(`~/.local/bin/positronic points to release ${target}, but config runtime is ${config.runtime ?? '(unset)'}`)
  })
}

/**
 * The release the lane jobs may still name. The update before a run asks this doctor first and
 * moves the jobs after, holding its lock all the while, so a killed update earns no allowance.
 */
async function releaseBeingLeft(config: InstallConfig, home: string, env: Env): Promise<string | undefined> {
  const pending = await unfinished(config, env, home).catch(() => null)
  if (pending === null || pending.previous === config.runtime) return undefined
  const locks = machineLocks({ instance: config.name, root: defaultLocksRoot(env, home) })
  const holders = await locks.holders({ kind: 'resource', resource: releaseCheckLock(config.name) }).catch(() => [])
  return holders.some(holder => !holderIsDead(holder, systemProbe)) ? pending.previous : undefined
}

async function checkLaneJobs(config: InstallConfig, home: string, run: Command, upgradeCommand: string, leaving: string | undefined, check: Check): Promise<void> {
  const schedule = doctorCommand(config, 'schedule')
  let laneJobsFix = `run ${schedule} under Node 24, 25 or 26 with herdr on PATH`
  await check('lane jobs', () => laneJobsFix, async () => {
    if (process.platform !== 'darwin' && process.platform !== 'linux') throw new Error('unsupported scheduler platform')
    const files = await readdir(jobDirectory(home, process.platform))
    const recallJob = namesFor(config.name).recallIndexJobLabel
    const directory = jobDirectory(home, process.platform)
    const platform = process.platform
    const enabled = new Set(config.lanes.filter(lane => lane.on).flatMap(lane => laneJobNames(config, lane, platform)))
    const jobs = new Map<string, string>()
    for (const file of files.filter(file => file.startsWith(jobPrefix(config)) && !file.startsWith(`${recallJob}.`) && /\.(plist|timer|service)$/.test(file)).sort()) {
      const reading = readMetadata([directory], join(directory, file))
      jobs.set(file, await (enabled.has(file) ? reading : reading.catch(() => null)) ?? '')
    }
    // `schedule` removes only the lane jobs Positronic wrote; a unit a person added under the prefix stays theirs.
    const extra = [...jobs.keys()].filter(file => !enabled.has(file))
    const stale = extra.filter(file => positronicLaneJob(file, jobs.get(file)!))
    if (stale.length) {
      laneJobsFix = `run ${schedule}; it removes the job files of lanes that are off, renamed or removed`
      throw new Error(`stale job ${stale.join(', ')}: no enabled lane has this name`)
    }
    for (const [file, text] of [...jobs].filter(([file]) => enabled.has(file))) {
      insist(!text.includes('/Cellar/'), `unstable Node path in ${file}`)
      if (!file.endsWith('.timer')) {
        if (positronicLaneJob(file, text)) {
          try { checkLaneRelease(file, text, config.runtime, leaving) } catch (error) {
            laneJobsFix = upgradeCommand
            throw error
          }
        }
        try { await checkLaneJob(file, text, run) } catch (error) {
          // `schedule` refuses to write over a unit Positronic did not write; `lane on` takes it over.
          if (!positronicLaneJob(file, text)) {
            const lane = config.lanes.find(lane => laneJobNames(config, lane, platform).includes(file))!
            laneJobsFix = `run ${doctorCommand(config, `lane on ${shellQuote(lane.name)}`)} to hand this job over to Positronic, and follow what it asks`
          }
          throw error
        }
      }
    }
    for (const lane of config.lanes.filter(lane => lane.on)) for (const file of laneJobNames(config, lane, platform)) insist(files.includes(file), `missing job ${lane.name}`)
    if (!extra.length) return []
    laneJobsFix = 'nothing to do if you added it; otherwise stop it and delete its file'
    return [`${extra.join(', ')} is not an enabled lane's job and Positronic did not write it, so schedule leaves it alone`]
  })
}

/**
 * The folder's version against the release `doctor` runs from. A shared command can be another instance's
 * release; an upgrade from it would move this one, so a folder that matches its own runtime only warns.
 */
async function checkRelease(folder: string, config: InstallConfig, packaged: string, runtimeAvailable: boolean, upgradeCommand: string, check: Check): Promise<void> {
  const versionOf = async (root: string): Promise<string> =>
    (JSON.parse((await readMetadata([root], join(root, 'package.json')))!) as { version: string }).version
  let fix = upgradeCommand
  await check('release', () => fix, async () => {
    insist(runtimeAvailable, 'configured release binary is missing or not executable')
    const running = await versionOf(packaged)
    const recorded = (await readMetadata([folder], join(folder, '.positronic-version')))?.trim()
    if (recorded === running) return []
    const runtime = config.runtime
    const configured = runtime === undefined ? undefined : await versionOf(resolve(dirname(runtime), '..')).catch(() => undefined)
    insist(runtime !== undefined && recorded === configured, 'engine and skeleton version differ')
    fix = `run ${doctorCommand(config, 'doctor')}`
    return [`this doctor is release ${running}, but the instance runs ${recorded}`]
  })
}

async function installChecks(folder: string, home: string, run: Command, packaged: string, env: Env, check: Check, warn: Warn, report: (line: string) => void): Promise<void> {
  const config = await readConfig(folder)
  const root = stateDir(config.name, env, home)
  for (const directory of [root, join(dirname(root), 'machine')]) {
    try {
      const removed = await clearAbandonedDrafts(directory)
      if (removed > 0) report(`green record drafts: removed ${removed} abandoned draft(s) in ${directory}`)
    } catch (error) {
      report(`warn record drafts: ${String(error)}`)
    }
  }
  await warn('unended runs', `run ${doctorCommand(config, 'run end <run>')}`, async () => {
    const runs = join(root, 'runs')
    const entries = await readdir(runs, { withFileTypes: true }).catch(() => [])
    const locks = machineLocks({ instance: config.name, root: defaultLocksRoot(env, home) })
    const problems: string[] = []
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const text = await readText(join(runs, entry.name, 'log.jsonl')).catch(() => null)
      if (text === null) continue
      const kinds = committedLogKinds(text)
      const lastClaim = kinds.lastIndexOf('run.claimed')
      const lastEnd = kinds.lastIndexOf('run.ended')
      if (lastClaim < 0 || lastEnd > lastClaim) continue
      if (await runClaimIsLive(locks, config.name, entry.name)) continue
      problems.push(`${entry.name} has no run.ended and no live daemon`)
    }
    return problems
  })
  const runtime = config.runtime
  const runtimeAvailable = runtime !== undefined && await stat(runtime).then(async (file) => {
    if (!file.isFile()) return false
    await access(runtime, constants.X_OK)
    return true
  }).catch(() => false)
  const upgradeArgs = `--folder ${shellQuote(config.folder)} --apply`
  const restore = runtime === undefined ? '' : `restore the configured release binary at ${shellQuote(runtime)} or `
  const upgradeCommand = runtimeAvailable
    ? `run ${doctorCommand(config, 'upgrade', upgradeArgs)}`
    : `${restore}explicitly select the intended release and run its upgrade with ${upgradeArgs}`
  await warn('instance guards', upgradeCommand + '; trust the project and its hooks in the harness, then restart the session', () => instanceHookProblems(folder, run))
  if (config.chat.harness === 'codex' || config.tasks.harnesses.includes('codex')) {
    await warn('Codex hook trust', 'in Codex, open /hooks and approve the Positronic shell guard', async () => [
      'Codex requires separate approval of project hooks',
    ])
  }
  await check('instance list', `restore missing folders, restart dead herdr sessions or remove dead entries, then run ${doctorCommand(config, 'init', '--force')} and select this folder`, () => checkInstanceList(config, home, env, run))
  await check('scope', 'declare absolute scope.repos, scope.recall and scope.vault in positronic.config.json', async () => {
    for (const key of ['repos', 'recall', 'vault'] as const) scopeRoots(config.scope, key)
  })
  await check('capabilities', `run ${doctorCommand(config, 'capabilities')} after config or MCP changes`, () => checkCapabilities(config, home, env))
  await checkAccounts(config, check)
  await checkHosts(config, env, check)
  await checkAgyLaunchMode(config, check)
  await checkAgySavedMode(config, home, check)
  await warnLegacyHarnessRoots(config, home, warn)
  await warn('lane spend', `record spend for each shared lane: ${doctorCommand(config, 'usage record')} --lane <lane> --id <provider event id> --amount <n> --unit <unit> --at <provider ISO time>`, () => lanesWithoutOwnSpend(config, home, env))
  await warn('armings', `repair or delete each named file, then arm again with ${doctorCommand(config, 'override-week', `--lane <lane> --instance ${shellQuote(config.name)}`)}`, () => armingProblems(config, home, env))
  await check('prerequisites', 'install the named tool or set git user.name and user.email', () => prerequisites(config, (program, args) => run(program, args, folder), process.versions.node, folder, true))
  await checkRelease(folder, config, packaged, runtimeAvailable, upgradeCommand, check)
  await checkStamp(config, env, run, check)
  await warn('positronic on PATH', `export PATH="${config.runtime ? dirname(config.runtime) : join(packaged, 'bin')}:$PATH"`, async () =>
    await onPath('positronic', env['PATH']) ? [] : ['positronic is not on PATH, so the chat pane, run pane and first wake cannot run it'])
  await check('asking skills', `${upgradeCommand}; review machine skipSkillFolders`, async () => {
    for (const directory of await skillFolders(config, home, env)) {
      // A skill the instance changed or wrote answers for itself, and Positronic leaves it alone.
      insist(await askingSkillOk(directory, config), `missing skill in ${directory}`)
    }
  })
  await checkChatPane(config, run, check)
  const runConfig = runSettings(config)
  await warn(`run pane (${runConfig.model} at ${runConfig.effort})`, `start the run pane with ${doctorCommand(config, 'start')}`, () => checkRunPane(config, run))
  await checkLaneJobs(config, home, run, upgradeCommand, await releaseBeingLeft(config, home, env), check)
  const repoint = runtime !== undefined && runtimeAvailable ? `run ln -sfn ${shellQuote(runtime)} ~/.local/bin/positronic` : upgradeCommand
  await checkReleaseLink(config, home, repoint, check)
  await warnLaneJobStates(config, home, run, warn)
  if (config.recall && typeof config.recall === 'object') await check('recall index job', `run ${doctorCommand(config, 'recall install')}`, async () => {
    if (process.platform !== 'darwin' && process.platform !== 'linux') throw new Error('unsupported scheduler platform')
    const { checkRecallJob } = await import('./recall-index.js')
    await checkRecallJob(config, home, process.platform)
  })
  if (config.recall && typeof config.recall === 'object') await check('recall index', `run ${doctorCommand(config, 'recall index')}; if memex refuses, check recall.memex.binary and recall.memex.root; if the index goes stale again, run ${doctorCommand(config, 'recall install')}`, async () => {
    const { checkRecallIndex } = await import('./recall-index.js')
    return checkRecallIndex(config, home, run)
  })
}

export async function doctor(folder: string, home = homedir(), run: Command = command, packaged = releaseRoot(), env: Env = process.env): Promise<Result> {
  const lines: string[] = []
  let failures = 0
  const check: Check = async (name, fix, fn) => {
    try {
      const problems = await fn()
      lines.push(problems?.length ? `warn ${name}: ${problems.join('; ')}; fix: ${typeof fix === 'string' ? fix : fix()}` : `green ${name}`)
    }
    catch (error) { failures++; lines.push(`red ${name}: ${String(error)}; fix: ${typeof fix === 'string' ? fix : fix()}`) }
  }
  const warn: Warn = async (name, fix, fn) => {
    try {
      const problems = await fn()
      lines.push(problems.length === 0 ? `green ${name}` : `warn ${name}: ${problems.join('; ')}; fix: ${typeof fix === 'string' ? fix : fix()}`)
    } catch (error) { lines.push(`warn ${name}: ${String(error)}; fix: ${typeof fix === 'string' ? fix : fix()}`) }
  }
  let root = folder
  await check('config', 'restore or edit positronic.config.json, or run init from the intended release in an empty folder', async () => {
    root = instanceFolder(folder)
    try { await readConfig(root) } catch (error) {
      if (error instanceof Error && error.message.startsWith('Missing positronic.config.json;')) {
        throw new Error('Missing positronic.config.json', { cause: error })
      }
      throw error
    }
  })
  if (!failures) await installChecks(root, home, run, packaged, env, check, warn, line => lines.push(line))
  return { code: failures ? 1 : 0, stdout: `${lines.join('\n')}\n`, stderr: '' }
}
