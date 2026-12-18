import { access, constants, readdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { RecordUnreadable, armedDir, herdrSession, readMetadata, repository, runHerdr, scopeRoots } from '@positronic/runtime'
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
import { jobDirectory, jobPrefix } from './scheduler-files.js'
import { checkCapabilities } from './capabilities.js'
import { laneJobFix } from './scheduler.js'
import { doctorLaneState } from './doctor-lane-state.js'
import type { DoctorLaneState } from './doctor-lane-state.js'
import { namesFor } from '../../../packages/deciding/src/names.js'
import { checkAccounts, readAccount } from './accounts.js'
import { checkInstanceList } from './instance-list.js'
import { lanesWithoutOwnSpend } from './lane-spend.js'
import { checkLaneJob, checkLaneRelease } from './lane-job-check.js'
import { positronicLaneJob } from './scheduler.js'
import { releaseLinkTarget } from './release-link.js'
import { buildAge, devSource, scratchInstall } from './doctor-build-age.js'
import type { BuildAge, BuildStamp } from './doctor-build-age.js'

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
    await warn(`lane job ${lane.name}`, () => state?.fix ?? laneJobFix(config, lane, platform, undefined, uid), async () => {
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

async function checkRunPane(config: Awaited<ReturnType<typeof readConfig>>, run: Command): Promise<readonly string[]> {
  const runPane = namesFor(config.name).runPane
  const response = JSON.parse(runHerdr(run, herdrSession(config), 'agent', 'get', runPane)) as { result?: { agent?: { name?: string; agent?: string; cwd?: string; agent_status?: string; interactive_ready?: boolean } } }
  const agent = response.result?.agent
  insist(agent?.name === runPane && (agent.interactive_ready === true || agent.agent_status === 'working') && agent.agent_status !== 'blocked', 'run pane has not answered in its session')
  insist(agent?.agent === 'claude' && agent.cwd && await realpath(agent.cwd) === await realpath(config.folder), 'run harness or folder differs from config')
  return []
}

async function checkAgyAutomaticMode(config: Awaited<ReturnType<typeof readConfig>>, home: string, check: Check): Promise<void> {
  const hasAgyPool = config.chat.harness === 'agy' || config.tasks.harnesses.includes('agy')
  const hasAgyRoute = Object.values(config.taskAgents?.byClass ?? {}).flat().some((entry) => {
    const entries = Array.isArray(entry) ? entry : [entry]
    return entries.some((candidate) => candidate.kind === 'agy')
  }) || config.taskAgents?.default.kind === 'agy'
  if (!hasAgyPool && !hasAgyRoute) return
  await check('agy automatic mode', 'set "agentMode": "auto" in ~/.gemini/antigravity-cli/settings.json', async () => {
    const file = join(home, '.gemini', 'antigravity-cli', 'settings.json')
    const raw = await readMetadata([home], file)
    if (raw === null) throw new Error(`${file} is missing`)
    let settings: unknown
    try { settings = JSON.parse(raw) } catch { throw new Error(`${file} is not valid JSON`) }
    insist(typeof settings === 'object' && settings !== null && !Array.isArray(settings) && (settings as Record<string, unknown>)['agentMode'] === 'auto', `${file} must set agentMode to auto`)
  })
}

/** The installed runtime's provenance stamp, then, for a development build, its age. */
async function checkStamp(config: Awaited<ReturnType<typeof readConfig>>, env: Env, run: Command, check: Check): Promise<void> {
  let built: BuildStamp | undefined
  await check('stamp', 'run positronic upgrade --folder <folder> --apply using a clean tagged release or set POSITRONIC_ALLOW_DEV_BUILD=1', async () => {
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
    age = buildAge(stamped, devSource(env), env, run)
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

async function installChecks(folder: string, home: string, run: Command, packaged: string, env: Env, check: Check, warn: Warn): Promise<void> {
  const config = await readConfig(folder)
  await check('instance list', 'restore missing folders, restart dead herdr sessions or remove dead entries, then run positronic init --force', () => checkInstanceList(config, home, env, run))
  await check('scope', 'declare absolute scope.repos, scope.recall and scope.vault in positronic.config.json', async () => {
    for (const key of ['repos', 'recall', 'vault'] as const) scopeRoots(config.scope, key)
  })
  await check('capabilities', 'run positronic capabilities --folder <folder> after config or MCP changes', () => checkCapabilities(config, home, env))
  await checkAccounts(config, check)
  await checkAgyAutomaticMode(config, home, check)
  await warnLegacyHarnessRoots(config, home, warn)
  await warn('lane spend', 'record spend for each shared lane: positronic usage record --folder <folder> --lane <lane> --id <provider event id> --amount <n> --unit <unit> --at <provider ISO time>', () => lanesWithoutOwnSpend(config, home, env))
  await warn('armings', 'repair or delete each named file, then arm again with positronic override-week --lane <lane> --instance <name>', () => armingProblems(config, home, env))
  await check('prerequisites', 'install the named tool or set git user.name and user.email', () => prerequisites(config, (program, args) => run(program, args, folder), process.versions.node, folder, true))
  await check('release', 'run positronic upgrade --folder <folder> --apply using the installed release', async () => {
    const manifest = JSON.parse((await readMetadata([packaged], join(packaged, 'package.json')))!) as { version: string }
    insist((await readMetadata([folder], join(folder, '.positronic-version')))?.trim() === manifest.version, 'engine and skeleton version differ')
  })
  await checkStamp(config, env, run, check)
  await warn('positronic on PATH', `export PATH="${config.runtime ? dirname(config.runtime) : join(packaged, 'bin')}:$PATH"`, async () =>
    await onPath('positronic', env['PATH']) ? [] : ['positronic is not on PATH, so the chat pane, run pane and first wake cannot run it'])
  await check('asking skills', 'run positronic upgrade --folder <folder> --apply; review machine skipSkillFolders', async () => {
    for (const directory of await skillFolders(config, home, env)) {
      // A skill the instance changed or wrote answers for itself, and Positronic leaves it alone.
      insist(await askingSkillOk(directory, config), `missing skill in ${directory}`)
    }
  })
  await check('chat', 'start chat and run panes with positronic start --folder <folder>', async () => {
    const chatPane = namesFor(config.name).chatPane
    const response = JSON.parse(runHerdr(run, herdrSession(config), 'agent', 'get', chatPane)) as { result?: { agent?: { name?: string; agent?: string; cwd?: string; agent_status?: string; interactive_ready?: boolean } } }
    const agent = response.result?.agent
    insist(agent?.name === chatPane && (agent.interactive_ready === true || agent.agent_status === 'working') && agent.agent_status !== 'blocked', 'chat has not answered in its session')
    insist(agent?.agent === config.chat.harness && agent.cwd && await realpath(agent.cwd) === await realpath(config.folder), 'chat harness or folder differs from config')
  })
  const runConfig = runSettings(config)
  await warn(`run pane (${runConfig.model} at ${runConfig.effort})`, 'start the run pane with positronic start --folder <folder>', () => checkRunPane(config, run))
  let laneJobsFix = 'run positronic schedule --folder <folder> under Node 24, 25 or 26 with herdr on PATH'
  await check('lane jobs', () => laneJobsFix, async () => {
    if (process.platform !== 'darwin' && process.platform !== 'linux') throw new Error('unsupported scheduler platform')
    const files = await readdir(jobDirectory(home, process.platform))
    const recallJob = namesFor(config.name).recallIndexJobLabel
    for (const file of files.filter(file => file.startsWith(jobPrefix(config)) && !file.startsWith(`${recallJob}.`))) {
      insist(config.lanes.some(lane => lane.on && file === `${jobPrefix(config)}${lane.name}.${process.platform === 'darwin' ? 'plist' : file.endsWith('.timer') ? 'timer' : 'service'}`), `stale job ${file}`)
      const text = await readMetadata([jobDirectory(home, process.platform)], join(jobDirectory(home, process.platform), file))
      insist(!text?.includes('/Cellar/'), `unstable Node path in ${file}`)
      if (!file.endsWith('.timer')) {
        if (positronicLaneJob(file, text ?? '')) {
          try { checkLaneRelease(file, text ?? '', config.runtime) } catch (error) {
            laneJobsFix = `run positronic upgrade --folder ${config.folder} --apply to repoint lane releases`
            throw error
          }
        }
        await checkLaneJob(file, text ?? '', run)
      }
    }
    for (const lane of config.lanes.filter(lane => lane.on)) for (const extension of process.platform === 'darwin' ? ['plist'] : ['timer', 'service']) insist(files.includes(`${jobPrefix(config)}${lane.name}.${extension}`), `missing job ${lane.name}`)
  })
  await check('release link', `run positronic upgrade --folder ${config.folder} --apply to repoint releases`, async () => {
    const link = await releaseLinkTarget(home)
    if (link.kind === 'symlink' && link.target !== undefined && (config.runtime === undefined || resolve(link.target) !== resolve(config.runtime))) {
      throw new Error(`~/.local/bin/positronic points to release ${link.target}, but config runtime is ${config.runtime ?? '(unset)'}`)
    }
    if (link.kind === 'regular-file') throw new Error('~/.local/bin/positronic is a regular file, not a release symlink')
  })
  await warnLaneJobStates(config, home, run, warn)
  if (config.recall && typeof config.recall === 'object') await check('recall index job', 'run positronic recall install --folder <folder>', async () => {
    if (process.platform !== 'darwin' && process.platform !== 'linux') throw new Error('unsupported scheduler platform')
    const { checkRecallJob } = await import('./recall-index.js')
    await checkRecallJob(config, home, process.platform)
  })
  if (config.recall && typeof config.recall === 'object') await check('recall index', 'run positronic recall index --folder <folder>; if memex refuses, check recall.memex.binary and recall.memex.root; if the index goes stale again, run positronic recall install --folder <folder>', async () => {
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
  await check('config', 'restore or edit positronic.config.json, or run init in an empty folder', async () => {
    root = instanceFolder(folder)
    await readConfig(root)
  })
  if (!failures) await installChecks(root, home, run, packaged, env, check, warn)
  return { code: failures ? 1 : 0, stdout: `${lines.join('\n')}\n`, stderr: '' }
}
