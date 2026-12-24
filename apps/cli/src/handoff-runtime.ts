/** Production handoff lifecycle over the instance's named Herdr session. */

import {
  HARNESS_ADAPTERS, gitEnvFor, grantsGitPaths, launchArgsFor,
  type AdapterReadiness, type Effort, type HarnessAdapterName, type PaneId,
  taskRoleBounds,
} from '@positronic/deciding'
import {
  createHandoffWorktree, discardHandoffWorktreeAfterFailedStart, gitGrantsFor, gitPathsFor, type GitCommand,
} from '@positronic/runtime'
import type { HerdrRun, HandoffHarness } from '@positronic/runtime'

import { command } from './command.js'
import { herdrTaskRuntime } from './herdr-task.js'
import { stateDir } from './control.js'
import { harness as asHarness, launchRoot, type Harness, type InstallConfig } from './install-config.js'

const commandRun: HerdrRun = (program, args) => command(program, args)
const gitCommand: GitCommand = (program, args, cwd) => command(program, args, cwd)

const adapterName = (harness: Harness): HarnessAdapterName => harness === 'claude' ? 'claude-code' : harness

const readinessFault = (harness: string, readiness: AdapterReadiness): Error => {
  const detail = 'detail' in readiness ? `: ${readiness.detail}` : ''
  return new Error(`${harness} handoff pane is ${readiness.kind}${detail}; ask was not sent`)
}

const KNOWN_SIGN_IN = /signing in with the browser|click this link to log in/i
const READINESS_WAIT_MS = 3_000
const READINESS_POLL_MS = 250

const waitForReadiness = async (
  harness: Harness,
  adapter: ReturnType<(typeof HARNESS_ADAPTERS)[HarnessAdapterName]>,
  pane: PaneId,
  observe: (pane: PaneId) => ReturnType<ReturnType<typeof herdrTaskRuntime>['observePane']>,
): Promise<{ readonly kind: 'verified' | 'unverified' | 'blocked'; readonly detail?: string }> => {
  const deadline = Date.now() + READINESS_WAIT_MS
  let last: AdapterReadiness = { kind: 'unreadable', detail: 'no pane screen was returned' }
  let previousUnrecordedScreen: string | undefined
  while (true) {
    const observation = await observe(pane)
    if (observation.kind === 'closed') {
      return { kind: 'blocked', detail: `${harness} handoff pane closed before readiness could be checked` }
    }
    if (observation.screen.trim() === '') {
      if (Date.now() >= deadline) {
        return { kind: 'blocked', detail: `${harness} handoff pane remained empty for ${READINESS_WAIT_MS} ms; ask was not sent` }
      }
      await new Promise((resolve) => setTimeout(resolve, READINESS_POLL_MS))
      continue
    }
    if (KNOWN_SIGN_IN.test(observation.screen)) {
      return { kind: 'blocked', detail: `${harness} handoff pane shows a sign-in screen; ask was not sent` }
    }
    last = adapter.readiness(observation.screen)
    if (last.kind === 'ready') return { kind: 'verified' }
    if (last.kind === 'refusal' || last.kind === 'choice' || last.kind === 'usage-limit') {
      return { kind: 'blocked', detail: readinessFault(harness, last).message }
    }
    if (last.detail.includes('did not start')) {
      return { kind: 'blocked', detail: readinessFault(harness, last).message }
    }
    if (harness !== 'claude' && harness !== 'codex') {
      if (previousUnrecordedScreen === observation.screen) return { kind: 'unverified' }
      previousUnrecordedScreen = observation.screen
    }
    if (Date.now() >= deadline) {
      return { kind: 'blocked', detail: readinessFault(harness, last).message }
    }
    await new Promise((resolve) => setTimeout(resolve, READINESS_POLL_MS))
  }
}

/**
 * The CLI lifecycle port. Injected commands keep tests away from real Herdr and harnesses.
 * `gitPaths` names the handoff worktree's git paths a Codex or Copilot pane is granted
 * (`gitPathsFor`); the worktree is linked, so they span the main `.git` and its own.
 */
export const handoffHarness = (
  config: InstallConfig,
  selectedHarness: string,
  run: HerdrRun = commandRun,
  git: GitCommand = gitCommand,
  stateDirectory = stateDir(config.name, process.env),
  gitPaths: (cwd: string) => Promise<readonly string[]> = gitPathsFor,
): HandoffHarness => {
  const harness: Harness = asHarness(selectedHarness)
  const task = herdrTaskRuntime(config, run)
  return {
    start: async ({ id, repo, ask, model, integrationLane, effort, preserveWorktree }: Parameters<HandoffHarness['start']>[0] & { readonly effort?: Effort }) => {
      const worktree = await createHandoffWorktree(stateDirectory, config.name, repo, id, git, { reuse: preserveWorktree === true })
      const discardFailedStart = async () => {
        if (!preserveWorktree) await discardHandoffWorktreeAfterFailedStart(repo, worktree.path, git)
      }
      try {
        const configRoot = config.integrations?.some((lane) => lane.name === integrationLane)
          ? launchRoot(config, harness, integrationLane)
          : undefined
        const adapter = HARNESS_ADAPTERS[adapterName(harness)]({
          ...(configRoot === undefined ? {} : { configRoot }),
          launch: task.launch,
        })
        // Granted the worktree's git paths and kept off `.git/config`;
        // Codex's grants go relative to its cwd so the launch line stays short.
        const granted = grantsGitPaths(harness) ? await gitPaths(worktree.cwd) : []
        const gitEnv = gitEnvFor(harness, granted)
        const grants = await gitGrantsFor(harness, worktree.cwd, granted)
        const launched = await adapter.start({
          name: id, model, cwd: worktree.cwd, ...(effort === undefined ? {} : { effort }),
          args: launchArgsFor(harness, effort === undefined ? {} : { effort }, undefined, undefined, grants),
          ...(gitEnv === undefined ? {} : { env: gitEnv }),
        })
        const readiness = await waitForReadiness(harness, adapter, launched.runner as PaneId, task.observePane)
        if (readiness.kind === 'blocked') {
          const detail = [readiness.detail ?? `${harness} handoff pane is blocked`]
          try { await task.closeWorkspace(id) } catch (error) {
            detail.push(`workspace cleanup failed: ${error instanceof Error ? error.message : String(error)}`)
          }
          try { await discardFailedStart() } catch (error) {
            detail.push(`worktree cleanup failed: ${error instanceof Error ? error.message : String(error)}`)
          }
          return { sessionId: id, readiness: 'blocked', detail: detail.join('; ') }
        }
        // The role follows the ask: an ask that opens with a slash command still opens the prompt.
        await task.sendPrompt(id, `${ask}\n\n${taskRoleBounds(config.name)}`)
        return { sessionId: id, readiness: readiness.kind }
      } catch (error) {
        const cleanupFailures: string[] = []
        try { await task.closeWorkspace(id) } catch (cleanupError) {
          cleanupFailures.push(`workspace cleanup failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`)
        }
        try { await discardFailedStart() } catch (cleanupError) {
          cleanupFailures.push(`worktree cleanup failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`)
        }
        if (cleanupFailures.length > 0) {
          const startFailure = error instanceof Error ? error.message : String(error)
          throw new Error(`${startFailure}; ${cleanupFailures.join('; ')}`, { cause: error })
        }
        throw error
      }
    },
    hasSession: async (id) => task.hasAgent(id),
    stop: async (id) => { await task.stopTurn(id) },
    resume: async (id, reply) => { await task.sendPrompt(id, reply) },
  }
}
