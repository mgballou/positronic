/**
 * The pure core. No clock, no randomness, no I/O, and no import of another
 * workspace package — both lint-enforced (§2).
 *
 * This file is the package's only public surface. Nothing outside it may reach
 * into `src/` (§3 of the architectural sensibility).
 */

export * from './errors.js'
export * from './primitives.js'
export * from './queue.js'
export * from './recap.js'
export * from './schema.js'
export * from './agent.js'
export * from './ask-route.js'
export * from './roles.js'
export * from './calibrate.js'
export * from './usage.js'
export * from './commitment.js'
export * from './completion.js'
export * from './brief-check.js'
export * from './config.js'
export * from './decide.js'
export * from './event.js'
export * from './fault.js'
export * from './goal-brief.js'
export { collectSelfCheck } from './self-check.js'
export type { SelfCheckInput, SelfCheckIssue, SelfCheckRecord, SelfCheckVerdict } from './self-check.js'
export * from './finding-confidence.js'
export * from './fable-turn.js'
export * from './headroom.js'
export * from './helper.js'
export * from './lane-wake.js'
export * from './prompt.js'
export * from './routing.js'
export {
  agentFor,
  resolveTaskAgent,
  argsFor,
  launchArgsFor,
  gitEnvFor,
  gitGrantArgsFor,
  grantsGitPaths,
  sourceFilesFor,
  claudeArgsFor,
  runnerChainFor,
  routedLinksFor,
  pinnedChainFor,
  pinnedLinksFor,
  unknownWorkKindOf,
  whyWorkKindForbids,
  forbiddenModelNamedBy,
  blockedModelNamedBy,
  whyModelBlocked,
  isBenched,
  isMeterPool,
  poolAgentFor,
  benchedPoolNamedBy,
  servedChainFor,
  droppedLinksFor,
  poolFor,
  runnerEntriesOf,
  whyModelCannotRun,
  whyLinkCannotRun,
  loginFor,
  runnerEnvFor,
  DEFAULT_RUNNER_KIND,
  reviewerAbove,
  RELEASE_ROUTING_TABLE,
  RUNNER_FAULT_NAMES,
  RUNNER_FAULT_KIND,
  RUNNER_FAULT_PRE_START,
  RUNNER_EXECUTABLE,
  CODEX_USAGE_LIMIT_TEXT,
  CODEX_NETWORK_UNREACHABLE_TEXT,
} from './task-agent.js'
export type { ChosenAgent, RoutedLink, RunnerFaultName, TaskAgentResolution } from './task-agent.js'
export * from './pool-budget.js'
export * from './pool-reader.js'
export * from './lane-budget.js'
export * from './lane-reconcile.js'
export * from './lane-ledger-projection.js'
export * from './arm.js'
export * from './integration-adapter.js'
export * from './adapter-kit/fixtures.js'
export * from './adapters/harness.js'
export * from './adapters/pane-screen.js'
export * from './adapters/claude-code.js'
export * from './adapters/codex.js'
export * from './adapters/unrecorded.js'
export * from './adapters/cursor.js'
export * from './adapters/copilot.js'
export * from './adapters/opencode.js'
export * from './adapters/pi.js'
export * from './adapters/registry.js'
export * from './window.js'
export * from './week.js'
export * from './sweep.js'
export * from './typed-decision.js'
export * from './screens/index.js'
export * from './adapter-kit/screens/index.js'
export * from './families.js'
export * from './ask-policy.js'
export * from './read-model.js'
export * from './supervision.js'
export * from './autonomy.js'
export * from './fan-out.js'
export * from './fan-out-candidates.js'
