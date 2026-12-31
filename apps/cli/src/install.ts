import { homedir } from 'node:os'
import { parseArgs } from 'node:util'
import { join, resolve } from 'node:path'
import type { Ask } from './install-config.js'
import { questions, writeConfig } from './install-config.js'
import { readConfig } from './install-config.js'
import { readMetadata, recordAgyWorkspaceTrust } from '@positronic/runtime'
import { installRelease, releaseRoot } from './install-release.js'
import { installInstanceHooks } from './instance-hooks.js'
import type { Env, Result } from './control.js'
import type { Command } from './command.js'
import { command, invokedCommand } from './command.js'
import { prerequisites } from './prerequisites.js'
import { startChat, nextStep, shellQuote } from './chat.js'
import { startRunPane } from './run-pane.js'
import { folderTrust, firstCommit } from './trust.js'
import { keptSkills, writeSkills } from './skills.js'
import { schedule } from './schedule-command.js'
import { doctor } from './doctor.js'
import { requestFirstWake } from './first-wake.js'
import { installedRuntime } from './installed-runtime.js'
import { clearPending } from './release-pin.js'
import { writeCapabilities } from './capabilities.js'
import { validateConfig } from './config-validation.js'
import { claimInstance, registerInstance } from './instance-list.js'

export async function init(argv: string[], ask: Ask, home = homedir(), run: Command = command, packaged = releaseRoot(), node = process.versions.node, env: Env = process.env): Promise<Result> {
  let guidance = ''
  try {
    const { values } = parseArgs({ args: argv, options: { from: { type: 'string' }, force: { type: 'boolean' }, 'dry-run': { type: 'boolean' }, 'herdr-session': { type: 'string' }, remote: { type: 'string' } } })
    if (values.remote !== undefined && !values.remote.trim()) throw new Error(`--remote needs a URL; fix: ${invokedCommand('init --remote <url>')}`)
    let config = await questions(ask, home)
    const existing = await readMetadata([config.folder], join(config.folder, 'positronic.config.json'))
    if (values.force && existing !== null) {
      const saved = await readConfig(config.folder)
      if (saved.name !== config.name) throw new Error('Refusing a different instance; fix: choose its existing name or another folder')
      config = { ...saved, ...config, scope: saved.scope, roots: saved.roots, seeds: saved.seeds, recall: saved.recall, ...(saved.integrations ? { integrations: saved.integrations } : {}) }
      config.session = values['herdr-session'] ?? saved.session
    } else {
      config.session = values['herdr-session'] ?? config.name
      config.seedCeilingVersion = 1
    }
    validateConfig(config)
    if (values.remote !== undefined && existing !== null) throw new Error(`--remote applies to a new install; fix: git -C ${shellQuote(config.folder)} remote add origin ${shellQuote(values.remote)}`)
    await claimInstance(config, home, env)
    await prerequisites(config, run, node, values.from ? resolve(values.from) : join(packaged, 'skeleton'), values.force)
    if (values.force && existing === null) await prerequisites(config, run, node, values.from ? resolve(values.from) : join(packaged, 'skeleton'))
    if (values['dry-run']) return { code: 0, stdout: `Dry run: ${config.name} in ${config.folder}\n`, stderr: '' }
    const warning = values.force && existing !== null ? values.from ? 'Warning: --from is development only; existing instance files preserved.\n' : '' : await installRelease(config.folder, values.from, packaged)
    config.runtime = await installedRuntime(packaged, home, config.name)
    await writeConfig(config)
    // As in `upgrade`: this release was chosen by hand, so no scheduled start may undo it.
    await clearPending(config.name, env, home)
    const hasAgyRoute = Object.values(config.taskAgents?.byClass ?? {}).flat().some((entry) => {
      const entries = Array.isArray(entry) ? entry : [entry]
      return entries.some((candidate) => candidate.kind === 'agy')
    }) || config.taskAgents?.default.kind === 'agy'
    if (config.chat.harness === 'agy' || config.tasks.harnesses.includes('agy') || hasAgyRoute) {
      await recordAgyWorkspaceTrust(config.folder, home)
    }
    guidance = (await folderTrust(config, home)).join('\n')
    const kept: string[] = []
    await writeSkills(config, home, env, packaged, kept)
    guidance = [guidance, keptSkills(kept).trimEnd()].filter(Boolean).join('\n')
    await writeCapabilities(config, home, env)
    const armHooks = () => installInstanceHooks(config.folder, packaged, run)
    if (existing === null) await firstCommit(config, run, armHooks)
    else await armHooks()
    // origin exists before a lane job loads, or the output says nothing leaves this disk.
    if (existing === null && values.remote !== undefined) run('git', ['remote', 'add', 'origin', values.remote], config.folder)
    const remoteNote = existing === null && values.remote === undefined ? `No remote: commits stay on this disk; fix: git -C ${shellQuote(config.folder)} remote add origin <url>\n` : ''
    await startChat(config, run, undefined, undefined, home, env)
    await startRunPane(config, (program, args) => run(program, args), home)
    const jobs = await schedule(config, home, run, packaged)
    await registerInstance(config, home, env)
    const health = await doctor(config.folder, home, run, packaged, env)
    if (health.code) return { ...health, stdout: `${guidance}\n${health.stdout}`, stderr: warning }
    if (existing === null) requestFirstWake(config, run)
    return { code: 0, stdout: `Installed ${config.name} in ${config.folder}\n${guidance}\n${remoteNote}${jobs}${health.stdout}${nextStep(config)}`, stderr: warning }
  } catch (error) {
    return { code: 1, stdout: guidance ? `${guidance}\n` : '', stderr: `${error instanceof Error ? error.message : String(error)}\n` }
  }
}
