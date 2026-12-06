import type { ArmInstant, ArmReading, ModelCapability } from '../arm.js'
import type { PoolAgentConfig } from '../config.js'
import type {
  AdapterStartRequest,
  AdapterStartResult,
  IntegrationAdapter,
} from '../integration-adapter.js'

/** The supported harnesses, spelled as the kit's fixtures spell them. */
export const HARNESS_ADAPTER_NAMES = [
  'claude-code',
  'codex',
  'cursor',
  'copilot',
  'opencode',
  'pi',
  'agy',
] as const
export type HarnessAdapterName = (typeof HARNESS_ADAPTER_NAMES)[number]

/**
 * **The variable that moves each harness off its default config root.** The
 * same table `apps/cli/src/chat.ts` passes to herdr for the chat pane, so an
 * instance's `roots` entry means one thing at both doors.
 */
export const CONFIG_ROOT_VARIABLE: Readonly<Partial<Record<HarnessAdapterName, string>>> = {
  'claude-code': 'CLAUDE_CONFIG_DIR',
  codex: 'CODEX_HOME',
  cursor: 'CURSOR_CONFIG_DIR',
  copilot: 'COPILOT_HOME',
  opencode: 'OPENCODE_CONFIG_DIR',
  pi: 'PI_CODING_AGENT_DIR',
}

/** One process to start: what the adapter decided, before anything runs it. */
export type HarnessLaunch = {
  readonly name?: string
  readonly attempt?: number
  readonly harness: HarnessAdapterName
  readonly command: string
  readonly args: readonly string[]
  readonly env: Readonly<Record<string, string>>
  readonly cwd: string
  /** Paths the pane sources, in order, before the agent starts. Never their contents. */
  readonly sourceFiles?: readonly string[]
  /** The mode and allowlist a Claude pane must load; `AdapterStartRequest.poolAgent`. */
  readonly poolAgent?: PoolAgentConfig
}

/**
 * **The one door to a running harness.** `packages/deciding` has no I/O, so an adapter
 * builds the launch and hands it here; the runtime opens the pane, and a test
 * records the launch instead.
 */
export type HarnessLauncher = (launch: HarnessLaunch) => Promise<AdapterStartResult>

/**
 * What a harness printed about its own usage windows, read and not judged.
 * `live` is false for a pane repainting an old figure (Claude Code's payload
 * drops its five-hour block when idle). Percentages are as printed; resets are
 * epoch milliseconds, or `null` when nothing named one.
 */
export type HarnessWindows = {
  readonly harness: HarnessAdapterName
  readonly live: boolean
  readonly fiveHour: { readonly percent: number; readonly resetAt: number | null } | null
  readonly week: { readonly percent: number; readonly resetAt: number | null } | null
  readonly source: string
}

/**
 * **The usage rules the adapter defers to.** Freshness, idle-pane exclusion and
 * the high-water across panes belong to the usage meter; an adapter only reads
 * what the harness printed and asks this whether it is a reading.
 */
export type UsageRules = {
  readonly reading: (windows: HarnessWindows, ctx: { readonly now: ArmInstant }) => ArmReading | null
}

/**
 * **No rules wired: no harness figure becomes an arm reading.** The default
 * until PR #7's rules are passed in. A printed percentage with nobody to say it
 * is fresh and live is not evidence of room, so it is withheld rather than
 * guessed at.
 */
export const NO_USAGE_RULES: UsageRules = { reading: () => null }

export type HarnessAdapterOptions = {
  /** Set only for an explicitly selected integration account. */
  readonly configRoot?: string
  readonly launch: HarnessLauncher
  /** The models this integration declares; returned by `discover`. */
  readonly models?: readonly ModelCapability[]
  readonly usageRules?: UsageRules
}

/** Declared models, read back: no harness exposes a recorded model list yet. */
export const declaredModels =
  (models: readonly ModelCapability[] | undefined): NonNullable<IntegrationAdapter['discover']> =>
  async () =>
    models ?? []

/**
 * `start` for every harness: its own arguments, then the caller's, with the
 * config root set through the harness's own variable and nothing else.
 */
export const startWith =
  (
    harness: HarnessAdapterName,
    command: string,
    options: HarnessAdapterOptions,
    shape: (request: AdapterStartRequest) => {
      readonly args: readonly string[]
      readonly env?: Readonly<Record<string, string>>
    },
  ): IntegrationAdapter['start'] =>
  async (request) => {
    if (options.configRoot !== undefined && options.configRoot.trim() === '') {
      throw new Error(`${harness} needs a config root; none was given`)
    }
    if (options.configRoot !== undefined && CONFIG_ROOT_VARIABLE[harness] === undefined) {
      throw new Error(`${harness} has no supported config-root override`)
    }
    const { args, env = {} } = shape(request)
    const rootVariable = CONFIG_ROOT_VARIABLE[harness]
    const configEnv = options.configRoot === undefined || rootVariable === undefined ? {} : { [rootVariable]: options.configRoot }
    return options.launch({
      ...(request.name === undefined ? {} : { name: request.name }),
      ...(request.attempt === undefined ? {} : { attempt: request.attempt }),
      harness,
      command,
      args: [...args, ...request.args],
      env: { ...request.env, ...env, ...configEnv },
      cwd: request.cwd,
      ...(request.sourceFiles === undefined || request.sourceFiles.length === 0 ? {} : { sourceFiles: request.sourceFiles }),
      ...(request.poolAgent === undefined ? {} : { poolAgent: request.poolAgent }),
    })
  }
