import { homedir } from 'node:os'

import type { ChosenAgent, EventDraft, RunState, Task } from '@positronic/deciding'

import {
  HOST_HOLD, hostChecks, hostFleet, hostShell, hostStore, parseHosts, placementHolds, previewRow, statusText,
} from '../../../packages/hosts/src/index.js'
import type { FleetOptions, LocalRuntime, Runner, Shell } from '../../../packages/hosts/src/index.js'
import { command } from './command.js'
import { stateDir } from './control.js'
import type { Env } from './control.js'
import { herdrTaskRuntime } from './herdr-task.js'
import type { InstallConfig } from './install-config.js'

type Append = (event: EventDraft) => Promise<unknown>

/** What the daemon does about hosts between and at starts. Absent with no hosts configured. */
export type HostSteps = {
  readonly task: (append: Append) => {
    readonly placeTask: (task: Task, state: RunState, runner: Runner, prompt: string) => Promise<string | false>
    readonly hostUnknown: (task: string) => Promise<boolean>
    readonly runsElsewhere: (task: string) => Promise<boolean>
  }
  /** Release holds a host can now take; true when the log changed. */
  readonly lift: (state: RunState, append: Append) => Promise<boolean>
  /** Keep the row's next starts off this machine for the reason given; null lifts that. */
  readonly barLocal: (task: string, why: string | null) => void
  /** Where the row would start now. */
  readonly where: (task: Task, state: RunState) => Promise<'local' | 'remote' | 'wait'>
  readonly holds: (why: string) => boolean
}

export type HostedAgentsInput = {
  readonly config: InstallConfig
  readonly local: LocalRuntime
  readonly stateDirectory: string
  readonly env: Env
  readonly prompt: (task: Task, state: RunState, agent: ChosenAgent) => Promise<string>
  readonly now: () => number
  readonly shell?: Shell
}

const gitFor = (env: Env): FleetOptions['git'] => (args, cwd) =>
  command('git', [...args], cwd, { ...env, GIT_TERMINAL_PROMPT: '0' })

/**
 * The daemon's pane runtime over the configured hosts. With none configured it is
 * this machine's runtime unchanged, with no gate and no SSH.
 */
export function hostedAgents(input: HostedAgentsInput) {
  const { config, local, env, now } = input
  const hosts = parseHosts(config.hosts)
  if (hosts.length === 0) return { runtime: local, steps: undefined }
  const fleet = hostFleet({
    hosts, instance: config.name, session: config.session, stateDirectory: input.stateDirectory,
    localRoots: [env['HOME'] ?? homedir(), config.folder, input.stateDirectory],
    local, herdrPanes: (run) => herdrTaskRuntime(config, run), shell: input.shell ?? hostShell(env), git: gitFor(env), now,
  })
  const source = { folder: config.folder, prompt: input.prompt }
  const holds = placementHolds(fleet, source, now)
  const steps: HostSteps = {
    task: (append) => ({ placeTask: (task, state, runner, prompt) => holds.admit(task, state, append, runner, prompt), hostUnknown: fleet.isUnknown, runsElsewhere: fleet.isElsewhere }),
    barLocal: holds.barLocal,
    lift: async (state, append) => {
      if (state.phase === 'reporting' || state.phase === 'idle') { await fleet.retryStops(); return false }
      return holds.lift(state, append)
    },
    where: async (task, state) => {
      const placement = await previewRow(fleet, task, state, source)
      if (placement.kind === 'wait') return 'wait'
      return fleet.isRemoteHost(placement.host) ? 'remote' : 'local'
    },
    holds: (why) => why.startsWith(HOST_HOLD),
  }
  return { runtime: fleet.runtime, steps }
}

/** The host lines `status` adds; empty with no hosts configured. */
export async function hostStatus(config: InstallConfig, env: Env, home: string): Promise<string> {
  const hosts = parseHosts(config.hosts)
  if (hosts.length === 0) return ''
  const store = hostStore(stateDir(config.name, env, home))
  return statusText(hosts, await store.status(), await store.all())
}

type Check = (name: string, fix: string, fn: () => Promise<void>) => Promise<void>

/** `doctor`'s checks for each ssh host. */
export async function checkHosts(config: InstallConfig, env: Env, check: Check, shell: Shell = hostShell(env)): Promise<void> {
  for (const host of parseHosts(config.hosts)) {
    for (const result of hostChecks(shell, host, config.session, config.tasks.harnesses)) {
      await check(result.name, result.fix ?? '', async () => { if (!result.ok) throw new Error(result.why) })
    }
  }
}
