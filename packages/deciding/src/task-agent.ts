/**
 * **Which model and effort a task agent starts on.**
 *
 * His ask, 15 September: *"make the daemon able to dispatch to different agent
 * sizes"*, keyed on the class every queue row already carries. So the answer is
 * a lookup and nothing more: the row's own `agent`, then its class's entry in
 * `taskAgents.byClass`, then `taskAgents.default`, then nothing. Fields merge
 * per key, so a class that names only a model keeps the default's effort, and
 * one that names only an `envFile` keeps the default's model.
 *
 * 16 September: *"classes should have more than one option for model to run on.
 * the field being an array rather than a string fixes this, in priority order."*
 * So both a class entry and a row's own `agent` accept either one object or an
 * array. The daemon tries each in order on a known fault, then falls to
 * `taskAgents.default`.
 *
 * **Nothing is the old behavior, byte for byte.** A config with no table
 * resolves every task to `{}`, and `{}` becomes `args: []`, preserving the
 * bare task start command.
 */

import type {
  Effort,
  PoolAgentConfig,
  PoolsConfig,
  ReviewTiersConfig,
  ArmThrottleConfig,
  TaskAgentConfig,
  TaskAgentKind,
  TaskAgentsConfig,
} from './config.js'
import { isClaudeEffort } from './config.js'
import { forbiddenUseWhy, isRoutedWorkKind, selectRoute } from './routing.js'
import type {
  RoutingOverride,
  RoutingResolutionRecord,
  RoutingSelection,
  RoutingSource,
  RoutingTable,
} from './routing.js'
import routingTable from './routing-table.json' with { type: 'json' }
import type { TaskId } from './primitives.js'
import { AGY_MODE_ARGS } from './adapters/agy.js'

export type { Effort, TaskAgentConfig, TaskAgentKind, TaskAgentsConfig } from './config.js'

/** The release routing table: the one table every start and step-up reads. */
export const RELEASE_ROUTING_TABLE: RoutingTable = routingTable
const RELEASE_TABLE = RELEASE_ROUTING_TABLE

/** The fields of a row that decide which runner, model and effort it starts on. */
type RoutedTask = {
  readonly class?: string
  readonly workKind?: string
  readonly agent?: TaskAgentConfig | readonly TaskAgentConfig[]
  readonly routingOverride?: RoutingOverride
}

export type ChosenAgent = {
  readonly kind?: TaskAgentKind
  readonly model?: string
  readonly effort?: Effort
  readonly pool?: string
  readonly arm?: string
  readonly role?: string
  readonly throttle?: ArmThrottleConfig
  readonly waitMinutes?: number
  /**
   * The file the pane sources before the agent starts. It is not an argument
   * and never becomes one — `argsFor` below does not read it — because the
   * runner it exists for takes its endpoint through the environment and has no
   * flag for one.
   */
  readonly envFile?: string
  /**
   * A settings file the pane sources before the agent starts. Same shape as
   * `envFile`, same mechanism, different purpose: this one configures the
   * agent's own Claude Code settings (the statusline that says which account
   * a pane is spending), not the provider endpoint.
   */
  readonly settings?: string
  /** Variables the pane starts with — `RunnerEnv` in `config.ts`, and `loginFor` below. */
  readonly env?: Readonly<Record<string, string>>
}

const over = (base: ChosenAgent, top: TaskAgentConfig | undefined): ChosenAgent => ({
  ...base,
  ...(top?.kind === undefined ? {} : { kind: top.kind }),
  ...(top?.model === undefined ? {} : { model: top.model }),
  ...(top?.effort === undefined ? {} : { effort: top.effort }),
  ...(top?.pool === undefined ? {} : { pool: top.pool }),
  ...(top?.arm === undefined ? {} : { arm: top.arm }),
  ...(top?.role === undefined ? {} : { role: top.role }),
  ...(top?.throttle === undefined ? {} : { throttle: top.throttle }),
  ...(top?.waitMinutes === undefined ? {} : { waitMinutes: top.waitMinutes }),
  ...(top?.envFile === undefined ? {} : { envFile: top.envFile }),
  ...(top?.settings === undefined ? {} : { settings: top.settings }),
  ...(top?.env === undefined ? {} : { env: top.env }),
})

/**
 * Normalize a single-or-array runner entry to an array. Exported because
 * `readQueue` checks a row's own entries before the chain is ever built, and a
 * second spelling of *one object or several* is a second thing to get wrong.
 */
export const runnerEntriesOf = (
  entry: TaskAgentConfig | readonly TaskAgentConfig[] | undefined,
): readonly TaskAgentConfig[] => {
  if (entry === undefined) return []
  if (Array.isArray(entry)) return entry as readonly TaskAgentConfig[]
  return [entry as TaskAgentConfig]
}

/**
 * The first runner in the chain. Callers that do not need fallback keep
 * working.
 *
 * **It is `runnerChainFor`'s first link and nothing of its own**, because it
 * used to be a second copy of the same resolution and the copies could
 * disagree. The runner adapter reads this to decide which runner's fixed rate
 * to cost a pane at, and the launcher reads the chain: on a row that overrode a
 * Codex class the two answered `codex` and `claude`, so the pane would have
 * been costed against a runner it was not.
 */
export function agentFor(
  task: RoutedTask,
  table: TaskAgentsConfig | undefined,
  routing?: RoutingSelection,
): ChosenAgent {
  return runnerChainFor(task, table, routing)[0] ?? {}
}

/**
 * **One link of the chain, and the layer that set its family and effort.**
 *
 * `source` is `undefined` only on a row with no work kind, which has no route
 * to record. The chain itself is `runnerChainFor`; this carries the reason
 * beside it, so a record names the layer that won rather than the table's
 * answer that lost.
 */
export type RoutedLink = {
  readonly agent: ChosenAgent
  readonly source: RoutingSource | undefined
}

/** The route a row's work kind and routing override select, if its kind has one. */
const routingOf = (task: RoutedTask, routing: RoutingSelection | undefined) =>
  routing ??
  (task.workKind === undefined
    ? undefined
    : selectRoute(
        {
          workKind: task.workKind,
          ...(task.routingOverride === undefined ? {} : { override: task.routingOverride }),
        },
        RELEASE_TABLE,
      ))

const setsRoute = (entry: TaskAgentConfig | undefined): boolean =>
  entry?.model !== undefined || entry?.effort !== undefined

/**
 * **The full priority chain, first choice first, default last.**
 *
 * Each entry in the chain is a `ChosenAgent` with the default merged under it,
 * so every runner carries the effort and model of its position. The chain ends
 * with the bare default when the array is exhausted.
 *
 * A single-object entry produces a one-element chain (plus the default if the
 * entry names a non-default runner). A missing table produces one element: the
 * row's first choice or `{}`.
 */
export function runnerChainFor(
  task: RoutedTask,
  table: TaskAgentsConfig | undefined,
  routing?: RoutingSelection,
): readonly ChosenAgent[] {
  return routedLinksFor(task, table, routing).map((link) => link.agent)
}

/** `runnerChainFor`, each link with the layer that chose its family and effort. */
export function routedLinksFor(
  task: RoutedTask,
  table: TaskAgentsConfig | undefined,
  routing?: RoutingSelection,
): readonly RoutedLink[] {
  const routed = routingOf(task, routing)
  const routeBase: ChosenAgent =
    routed === undefined ? {} : { model: routed.family, effort: routed.effort }
  const routeSource = routed?.source

  if (table === undefined) {
    const first = runnerEntriesOf(task.agent)[0]
    return first === undefined
      ? [{ agent: routeBase, source: routeSource }]
      : [{ agent: over(routeBase, first), source: setsRoute(first) ? 'row-agent' : routeSource }]
  }

  const cls = task.class
  const byClass =
    cls !== undefined && Object.hasOwn(table.byClass, cls) ? table.byClass[cls] : undefined
  const classEntries = runnerEntriesOf(byClass)
  const rowEntries = runnerEntriesOf(task.agent)

  const entries = rowEntries.length > 0 ? rowEntries : classEntries
  const layer: RoutingSource = rowEntries.length > 0 ? 'row-agent' : 'class-agent'
  const base = over(routeBase, table.default)
  const baseSource = setsRoute(table.default) ? 'default-agent' : routeSource

  if (entries.length === 0) {
    return [{ agent: over({}, base), source: baseSource }]
  }

  /**
   * **A row's own `agent` replaces its class's chain; it never merges with it
   * field by field.**
   *
   * It used to lay the row's entries over `classEntries[0]`, so a row naming a
   * model and no `kind` inherited the class's runner. On 23 September
   * `cd-moba-camera-rig` was a `render` row — whose class chain begins
   * `{kind: 'codex', model: 'gpt-6-luna', pool: 'codex-luna'}` — and carried
   * `{model: 'claude-opus-5', effort: 'medium', pool: 'claude'}`. The merge
   * produced `kind: 'codex'` with `model: 'claude-opus-5'`, so a Codex pane
   * opened on a Claude model and the API refused it: *"The 'claude-opus-5'
   * model is not supported when using Codex with a ChatGPT account."* The pane
   * then read as done and held a Claude slot until the desk abandoned it.
   *
   * No reading of that merge is safe, because the two fields that decide what
   * starts — `kind` and `model` — arrive from different places and nothing
   * compared them. So the row's entries stand on the table default alone,
   * which is the one base that cannot name another runner's model. A row entry
   * with no `kind` is a `claude` row, which is what `whyModelCannotRun` reads,
   * and `readQueue` refuses the pairs that cannot work before anything starts.
   */
  // Row overrides bypass configuration validation. Do not let an inherited
  // Codex-only effort cut an otherwise valid Claude link from their chain.
  const { effort: defaultEffort, ...defaultWithoutEffort } = table.default
  const claudeBase = defaultEffort !== undefined && !isClaudeEffort(defaultEffort)
    ? over(routeBase, defaultWithoutEffort)
    : base
  const chain: RoutedLink[] = entries.map((entry) => ({
    agent: over(entry.kind === 'claude' ? claudeBase : base, entry),
    source: setsRoute(entry) ? layer : baseSource,
  }))

  // Append the bare default as last resort if the chain's last entry
  // names a non-default runner kind
  const last = chain[chain.length - 1]?.agent
  if (last?.kind !== undefined && last.kind !== (base.kind ?? undefined)) {
    chain.push({ agent: over({}, base), source: baseSource })
  }

  return chain
}

/**
 * **The work kind a row names that the release table has no entry for, or
 * `null`.** The records contract refuses such a row at the file; this is the
 * door a hand-built state or an older log comes in by, and `decide` refuses
 * the row `unknown-work-kind` rather than letting one typo end the tick.
 */
export const unknownWorkKindOf = (task: { readonly workKind?: string }): string | null =>
  task.workKind === undefined || isRoutedWorkKind(task.workKind, RELEASE_TABLE)
    ? null
    : task.workKind

/**
 * **Why the row's work kind forbids the model this link would start, or
 * `null`.** Read on the final link, after row, class and default precedence,
 * because any of the three can name a model the table's own answer never
 * would: ADR 0032's visual work is *"never Luna"* whoever chose the runner.
 */
export const whyWorkKindForbids = (
  task: { readonly workKind?: string },
  chosen: ChosenAgent,
): string | null => {
  if (task.workKind === undefined || chosen.model === undefined) return null
  const entry = isRoutedWorkKind(task.workKind, RELEASE_TABLE)
    ? RELEASE_TABLE[task.workKind]
    : undefined
  return entry === undefined
    ? null
    : forbiddenUseWhy(task.workKind, entry.forbiddenFamilies ?? [], chosen.model)
}

/**
 * **The forbidden model a row names in its own `agent`, as the reason, or
 * `null`.** The rule `benchedPoolNamedBy` keeps for pools: a row that asked for
 * the model by name is refused, rather than quietly started on a link it did
 * not ask for. A class or default link that names one is only cut.
 */
export function forbiddenModelNamedBy(
  task: RoutedTask,
  table: TaskAgentsConfig | undefined,
): string | null {
  const own = runnerEntriesOf(task.agent).length
  for (const chosen of runnerChainFor(task, table).slice(0, own)) {
    const why = whyWorkKindForbids(task, chosen)
    if (why !== null) return why
  }
  return null
}

/**
 * **Why the person's `taskAgents.blocked` list forbids this model, or `null`.**
 *
 * FM-HP-04: a model the person never uses spends a window other models share.
 * The match is `forbiddenUseWhy`'s, so a blocked name reads the way a routing
 * table's forbidden family does: the whole lower-cased model or one of its
 * hyphenated parts. A link that names no model starts on its runner's default,
 * which this cannot see, so it is not blocked here.
 */
export function whyModelBlocked(
  model: string | undefined,
  blocked: readonly string[] | undefined,
): string | null {
  if (model === undefined || blocked === undefined || blocked.length === 0) return null
  const name = model.toLowerCase()
  const parts = name.split(/[^a-z0-9.]+/)
  const hit = blocked.find((entry) => {
    const wanted = entry.toLowerCase()
    return name === wanted || parts.includes(wanted)
  })
  return hit === undefined ? null : `${model} is blocked: taskAgents.blocked names ${hit}`
}

/**
 * **The blocked model a row names in its own `agent`, as the reason, or
 * `null`.** `forbiddenModelNamedBy`'s rule: a row that asked for the model by
 * name is refused, never quietly started on a link it did not ask for.
 */
export function blockedModelNamedBy(task: RoutedTask, table: TaskAgentsConfig | undefined): string | null {
  for (const entry of runnerEntriesOf(task.agent)) {
    const why = whyModelBlocked(entry.model, table?.blocked)
    if (why !== null) return why
  }
  return null
}

export type TaskAgentResolution =
  | {
      readonly kind: 'resolved'
      readonly agent: ChosenAgent
      readonly routing?: RoutingResolutionRecord
    }
  | { readonly kind: 'refused'; readonly why: string }

/**
 * **Route a row's work kind, apply row, class and default precedence, and
 * record the agent that won.** The record carries the returned agent's model
 * and effort and the layer that chose them, so it can never say the table's
 * answer while the row starts on its own. A work kind the table lacks, or a
 * final link the work kind forbids, is refused with the reason.
 */
export function resolveTaskAgent(
  task: RoutedTask & { readonly id: TaskId },
  table: TaskAgentsConfig | undefined,
  routing?: RoutingSelection,
): TaskAgentResolution {
  const unknown = routing === undefined ? unknownWorkKindOf(task) : null
  if (unknown !== null) return { kind: 'refused', why: `no routing entry for work kind: ${unknown}` }

  const named = blockedModelNamedBy(task, table) ?? forbiddenModelNamedBy(task, table)
  if (named !== null) return { kind: 'refused', why: named }

  const cut = (agent: ChosenAgent): string | null =>
    whyModelBlocked(agent.model, table?.blocked) ?? whyWorkKindForbids(task, agent)
  const links = routedLinksFor(task, table, routing)
  const link = links.find((candidate) => cut(candidate.agent) === null)
  if (link === undefined) {
    const why = links.map((candidate) => cut(candidate.agent)).find(Boolean)
    return { kind: 'refused', why: why ?? 'no runner link remains' }
  }

  const selection = routingOf(task, routing)
  return {
    kind: 'resolved',
    agent: link.agent,
    ...(selection === undefined || task.workKind === undefined
      ? {}
      : {
          routing: {
            kind: 'routing.resolved',
            task: task.id,
            workKind: task.workKind,
            model: link.agent.model ?? selection.family,
            effort: link.agent.effort ?? selection.effort,
            source: link.source ?? selection.source,
          },
        }),
  }
}

/** The capacity bucket a selected runner consumes when no explicit pool exists. */
export const poolFor = (chosen: ChosenAgent, fallbackKind: string): string =>
  chosen.pool ?? fallbackKind

/* --------------------------------------------- which model runs on what -- */

/**
 * **The kind of last resort: what an assistant that names no `agent.kind` runs.**
 *
 * It is a default only for an assistant that runs on Claude. Every reader that
 * has a config reaches it through `taskKindOf` — `tuning.taskKind`, then
 * `agent.kind`, then this — and `readQueue`, which has none, is handed the
 * run's kind rather than reading this.
 */
export const DEFAULT_RUNNER_KIND = 'claude'

/**
 * **The login a pane starts with.** A runner entry's own `env` wins. With
 * none, a pane of the assistant's own kind starts on the assistant's own login,
 * `agent.env`, because the integration an assistant runs on is its kind *and*
 * the account it spends. A pane of another kind has no login of the
 * assistant's to inherit, so it takes its session's environment, and `doctor`
 * prints which.
 */
export const loginFor = (
  own: Readonly<Record<string, string>> | undefined,
  kind: string,
  assistant: {
    readonly kind?: string | undefined
    readonly env?: Readonly<Record<string, string>> | undefined
  },
): Readonly<Record<string, string>> | undefined =>
  own ?? (kind === (assistant.kind ?? DEFAULT_RUNNER_KIND) ? assistant.env : undefined)

/**
 * OpenCode's v2 TUI has no model flag, so hand the selected model to its inline
 * config. The caller merges this over the runner's login environment, making
 * the row's model take precedence over project and global defaults.
 */
export const runnerEnvFor = (
  kind: string,
  chosen: Pick<ChosenAgent, 'model'>,
): Readonly<Record<string, string>> | undefined =>
  kind === 'opencode' && chosen.model !== undefined
    ? { OPENCODE_CONFIG_CONTENT: JSON.stringify({ model: chosen.model }) }
    : undefined

/**
 * **Which runner serves which model family.** One table, because the
 * alternative is the pairing being decided at the launch site, where it is a
 * 400 from the provider at three in the morning rather than a refused row at
 * the door.
 *
 * A pattern, not a list of models: the names move every few weeks and a list
 * that has to be edited for each one would go stale silently, which is the
 * failure this closes rather than a second copy of it. A model matching no
 * pattern here is nobody's business and passes — `qwen3:8b` on `pi`, another
 * provider's model reached through `envFile`, a local build.
 *
 * **Each pattern is anchored and read against the lower-cased name.** It was a
 * case-sensitive `startsWith` over `claude-` and `gpt-` until the adversarial
 * review of 24 September (row 29) showed it both ways: `opus` and
 * `Claude-Opus-5` passed on Codex and `o4-mini` on Claude, while `gpt-oss:20b`
 * — open weights that Ollama serves on `pi` — was refused off the one runner
 * that has it. So the Claude CLI's own aliases are Claude names, the
 * OpenAI o-series is a Codex name, and `gpt-oss` belongs to no family.
 *
 * **A family runs on every runner that sells it, not on one.** Cursor and
 * Copilot each serve Claude and GPT models behind one seat, so `claude-*` on
 * `copilot` is a pair the provider answers, and a table with one runner per
 * family would refuse it at the door. `composer-*` is Cursor's own model and
 * runs nowhere else. A name Cursor or Copilot spells its own way —
 * `sonnet-4.5` — matches no pattern and passes, as `qwen3:8b` does on `pi`.
 */
const MODEL_FAMILIES: readonly {
  readonly label: string
  readonly pattern: RegExp
  readonly kinds: readonly TaskAgentKind[]
}[] = [
  {
    label: 'claude-*',
    pattern: /^(?:claude-|(?:opus|sonnet|haiku|fable|opusplan|best)(?:\[1m\])?$)/,
    kinds: ['claude', 'cursor', 'copilot'],
  },
  { label: 'gpt-*', pattern: /^gpt-(?!oss(?:$|[-:]))/, kinds: ['codex', 'cursor', 'copilot'] },
  { label: 'o<n>-*', pattern: /^o\d+(?:$|-)/, kinds: ['codex', 'cursor', 'copilot'] },
  { label: 'composer-*', pattern: /^composer(?:$|-)/, kinds: ['cursor'] },
]

/** `['codex', 'cursor', 'copilot']` as `codex, cursor or copilot`. */
const either = (kinds: readonly string[]): string =>
  kinds.length < 2 ? (kinds[0] ?? '') : `${kinds.slice(0, -1).join(', ')} or ${kinds.at(-1)}`

/**
 * **Why this runner cannot start this model, or `null` when it can.**
 *
 * Read on 23 September, when `cd-moba-camera-rig` started a Codex pane on
 * `claude-opus-5` and Codex answered `400 "The 'claude-opus-5' model is not
 * supported when using Codex with a ChatGPT account."` His words: *"never
 * should have been possible, models shouldnt ever be able to be called in a
 * place that doesnt have them."* So the pairing is checked at the door, by
 * `readQueue`, and never discovered at launch.
 *
 * **An `envFile` or an `arm` excuses any pair**, and that is not a loophole
 * left open — it is the only way the statement can be true. The excuse holds
 * because the launch sources the `envFile` before the agent starts and refuses
 * the start when the file is missing or unreadable (`sourceFilesFor`); without
 * that, the row would start on the default endpoint. Both fields say
 * the pane reaches an endpoint other than the runner's own, which is exactly
 * how a Claude runner serves a model no Anthropic account has. A pair with
 * neither is a pane talking to its runner's default endpoint, and the table
 * above knows what that endpoint serves.
 *
 * A row naming no model says nothing to check: the runner starts on whatever
 * it defaults to, which is by definition a model it has.
 */
export function whyModelCannotRun(chosen: {
  readonly kind?: TaskAgentKind | undefined
  readonly model?: string | undefined
  readonly effort?: Effort | undefined
  readonly pool?: string | undefined
  readonly envFile?: string | undefined
  readonly arm?: string | undefined
}, pools?: PoolsConfig): string | null {
  const model = chosen.model
  const kind = chosen.kind ?? DEFAULT_RUNNER_KIND
  if (kind === 'claude' && chosen.effort !== undefined && !isClaudeEffort(chosen.effort)) {
    return `the claude runner cannot use reasoning effort ${chosen.effort}`
  }
  if (kind === 'agy') {
    const pool = chosen.pool ?? 'agy'
    const models = pools?.[pool]?.models
    if (models === undefined || models.length === 0) return `the agy runner requires a nonempty allow-list at pools.${pool}.models`
    if (model === undefined || !models.includes(model)) return `the agy runner cannot start ${model ?? '(no model)'} — name an exact slug from pools.${pool}.models`
    const suffix = /-(low|medium|high|xhigh|max)$/.exec(model)?.[1]
    if (chosen.effort !== undefined && suffix !== undefined && chosen.effort !== suffix) return `the agy runner effort ${chosen.effort} disagrees with the -${suffix} suffix of ${model}`
    return null
  }
  if (model === undefined) return null
  if (chosen.envFile !== undefined || chosen.arm !== undefined) return null

  const name = model.toLowerCase()
  const family = MODEL_FAMILIES.find((f) => f.pattern.test(name))
  if (family === undefined || family.kinds.includes(kind)) return null

  return `the ${kind} runner cannot start ${model} — ${family.label} models run on ${either(family.kinds)}`
}

/**
 * **The chain, cut to the pools the row pinned it to.**
 *
 * `runnerChainFor` answers *what to try next*. This answers *and no further*.
 * A row carrying `pools` keeps its class chain and loses every link that would
 * land outside the pin; what is left is walked by `runnerAdmissionFor`
 * unchanged, so the waits, the falls and the `chainIndex` all keep meaning what
 * they meant. Pinning the whole chain is the identity, and pinning its first
 * link leaves a one-link chain, whose link is its own last — and the last link
 * already waits rather than falls. **That is the entire mechanism.** There is
 * no new kind of wait here and no new timer; there is one fewer place to fall
 * to. `Task.pools` carries the night this is for.
 *
 * **The fallback kind is required rather than read off a default**, for the
 * reason `held` is required on `refusalFor`: a link with no `kind` consumes the
 * pool named after the run's own runner, and a caller that guessed `'claude'`
 * for a Codex run would compare the pin against pool names the run never uses
 * and cut the chain to nothing. Every caller already has the figure.
 *
 * **Exact names, deliberately.** A pin of `['codex']` does not admit
 * `codex-luna` even though `codex` is its parent. The parent relation is how
 * capacity is shared, not how a row names what it wants, and the two readings
 * differ exactly where a mistake is expensive. An exact pin that matches
 * nothing is refused by name — `pin-names-no-runner` — where a generous one
 * would quietly hand the row a seat it did not ask for, which is the shape of
 * the defect this field exists to close.
 */
export function pinnedChainFor(
  task: RoutedTask & { readonly pools?: readonly string[] },
  table: TaskAgentsConfig | undefined,
  fallbackKind: string,
  /**
   * **Required, for the reason `fallbackKind` is.** A benched link is cut here
   * and nowhere else, so `decide`, the launcher and `observe` walk the same
   * links and a `chainIndex` means the same link to all three. A caller that
   * could leave this out would read index 1 as the benched link the core
   * skipped, and start it. `undefined` is a config with no pools table, where
   * nothing can be benched.
   */
  pools: PoolsConfig | undefined,
): readonly ChosenAgent[] {
  return pinnedLinksFor(task, table, fallbackKind, pools).map((link) => link.agent)
}

/** `pinnedChainFor` with each link's source, so a `chainIndex` finds both. */
export function pinnedLinksFor(
  task: Parameters<typeof pinnedChainFor>[0],
  table: TaskAgentsConfig | undefined,
  fallbackKind: string,
  pools: PoolsConfig | undefined,
): readonly RoutedLink[] {
  const landsOn = (chosen: ChosenAgent): string => poolFor(chosen, chosen.kind ?? fallbackKind)
  const pin = task.pools
  return servedLinksFor(task, table, fallbackKind, pools).filter(
    ({ agent }) =>
      (pin === undefined || pin.includes(landsOn(agent))) && !isBenched(landsOn(agent), pools),
  )
}

/**
 * **A pool that is a dollar meter and nothing else: no agent slots.** It is
 * benched by construction, so every rule that keeps a benched pool out of play
 * keeps work off it too. Zero slots on any other pool only holds new starts
 * until the cap is raised, so the budget and its reader are asked here too.
 */
export const isMeterPool = (pool: PoolsConfig[string]): boolean =>
  pool.concurrency === 0 && pool.budget?.shape === 'metered' && pool.budget.reader !== undefined

/**
 * **Whether a pool is out of play: benched itself, or below a pool that is.**
 *
 * Down the tree and not up it. `codex` is the shared ceiling `codex-luna`,
 * `codex-heavy` and `codex-astra` draw from, so benching it and missing a leaf
 * would leave that leaf on offer with slots no row could fill — the 27
 * September ask again, one pool shorter. Benching a leaf says nothing about
 * its parent or its siblings.
 */
export function isBenched(pool: string, pools: PoolsConfig | undefined): boolean {
  if (pools === undefined) return false
  const seen = new Set<string>()
  let current: string | undefined = pool
  while (current !== undefined && !seen.has(current)) {
    const at = pools[current]
    if (at !== undefined && (at.benched === true || isMeterPool(at))) return true
    seen.add(current)
    current = pools[current]?.parent
  }
  return false
}

/**
 * **How a pane in this pool starts: its own `agent`, then each parent's, per
 * key.** The same walk as `isBenched`, so a child of a pool that runs in
 * `dontAsk` does too unless it names a mode of its own. A pool no config
 * declares, or a tree that names no `agent`, is `{}` — the old start.
 */
export function poolAgentFor(pool: string, pools: PoolsConfig | undefined): PoolAgentConfig {
  if (pools === undefined) return {}
  const seen = new Set<string>()
  let found: PoolAgentConfig = {}
  let current: string | undefined = pool
  while (current !== undefined && !seen.has(current)) {
    found = { ...pools[current]?.agent, ...found }
    seen.add(current)
    current = pools[current]?.parent
  }
  return found
}

/**
 * **The benched pool a row names itself, or `null`.**
 *
 * A row names a pool through its own `agent` or its `pools` pin, and either is
 * the writer asking for that pool by name. A row that reaches one only through
 * its class does not name it: the class chain loses the link and the row runs
 * on what is left, which is what benching a pool is for. A row that asks for
 * the pool by name is refused `pool-benched`, rather than quietly handed a
 * seat it did not ask for — the reason `pin-names-no-runner` is exact.
 *
 * The row's own links are read off `runnerChainFor` rather than off the raw
 * entries, because an entry naming a `kind` and no `pool` lands on the pool
 * named after its kind, and the chain is where that is decided.
 */
export function benchedPoolNamedBy(
  task: Parameters<typeof pinnedChainFor>[0],
  table: TaskAgentsConfig | undefined,
  fallbackKind: string,
  pools: PoolsConfig | undefined,
): string | null {
  if (pools === undefined) return null
  const own = runnerEntriesOf(task.agent).length
  const named = [
    ...runnerChainFor(task, table)
      .slice(0, own)
      .map((chosen) => poolFor(chosen, chosen.kind ?? fallbackKind)),
    ...(task.pools ?? []),
  ]
  return named.find((pool) => isBenched(pool, pools)) ?? null
}

/**
 * **Why the runner a link would start on cannot start its model, or `null`.**
 *
 * `whyModelCannotRun` as the launcher sees the link: merged over
 * `taskAgents.default`, and with a missing `kind` filled from the run's
 * `tuning.taskKind` rather than from `DEFAULT_RUNNER_KIND`. `readQueue` checks
 * a row's raw `agent` at the door and has no config to do more, so a row naming
 * `claude-opus-5` and no `kind` passed there and started on Codex when the
 * default or `taskKind` said `codex` — the 23 September 400 by another road
 * (the adversarial review of 24 September, row 16). A class chain was never
 * checked at all.
 */
export const whyLinkCannotRun = (chosen: ChosenAgent, fallbackKind: string, pools?: PoolsConfig): string | null =>
  whyModelCannotRun({ ...chosen, kind: chosen.kind ?? (fallbackKind as TaskAgentKind) }, pools)

/**
 * **The chain, less every link whose runner cannot start its model.**
 *
 * `pinnedChainFor` cuts this rather than `runnerChainFor`, so `decide` and the
 * launcher walk the same links and a `chainIndex` means the same link to both.
 * A dropped link is one that would have opened a pane the provider refuses;
 * the next link is where that row was going to fall anyway. A chain with no
 * link left refuses the row `no-runner-serves-its-model`, every tick, as a
 * pin that names no runner does.
 */
export const servedChainFor = (
  task: Parameters<typeof runnerChainFor>[0],
  table: TaskAgentsConfig | undefined,
  fallbackKind: string,
  pools?: PoolsConfig,
): readonly ChosenAgent[] => servedLinksFor(task, table, fallbackKind, pools).map((link) => link.agent)

/**
 * The links of `routedLinksFor` that `servedChainFor` keeps. A link the row's
 * work kind forbids is cut here too, with the pairs no runner serves, so a
 * forbidden fallback is never a link the walk can fall to.
 */
const servedLinksFor = (
  task: Parameters<typeof runnerChainFor>[0],
  table: TaskAgentsConfig | undefined,
  fallbackKind: string,
  pools?: PoolsConfig,
): readonly RoutedLink[] =>
  routedLinksFor(task, table).filter(({ agent }) => whyLinkIsCut(task, agent, fallbackKind, pools, table) === null)

/**
 * Why `servedChainFor` cuts a link: the person blocked its model, its runner
 * cannot start the model, or its work kind forbids it.
 */
const whyLinkIsCut = (
  task: Parameters<typeof runnerChainFor>[0],
  chosen: ChosenAgent,
  fallbackKind: string,
  pools: PoolsConfig | undefined,
  table: TaskAgentsConfig | undefined,
): string | null =>
  whyModelBlocked(chosen.model, table?.blocked) ??
  whyLinkCannotRun(chosen, fallbackKind, pools) ??
  whyWorkKindForbids(task, chosen)

/**
 * **The links `servedChainFor` dropped, each with the reason**, in chain order.
 *
 * A chain left empty is refused `no-runner-serves-its-model` and says so. A
 * chain that loses a link and keeps another said nothing: the row started on
 * the next link as though the class had named it first, and only `doctor`
 * could tell. `task.started` carries these as `dropped`,
 * so the run log names the link the row went past and why.
 */
export const droppedLinksFor = (
  task: Parameters<typeof runnerChainFor>[0],
  table: TaskAgentsConfig | undefined,
  fallbackKind: string,
  pools?: PoolsConfig,
): readonly { readonly runner: string; readonly model: string; readonly why: string }[] =>
  runnerChainFor(task, table).flatMap((chosen) => {
    const why = whyLinkIsCut(task, chosen, fallbackKind, pools, table)
    return why === null
      ? []
      : [{ runner: chosen.kind ?? fallbackKind, model: chosen.model ?? '', why }]
  })

/** A review may only use the next configured tier above the code author's model. */
export function reviewerAbove(
  author: string | undefined,
  tiers: ReviewTiersConfig | undefined,
):
  | { readonly kind: 'chosen'; readonly model: string }
  | { readonly kind: 'refused'; readonly why: string } {
  if (author === undefined)
    return { kind: 'refused', why: 'the code task has no configured model to rank' }
  if (tiers === undefined)
    return { kind: 'refused', why: `no review tier list ranks ${author}` }
  const at = tiers.models.indexOf(author)
  if (at < 0) return { kind: 'refused', why: `${author} is not in the review tier list` }
  if (tiers.models.lastIndexOf(author) !== at)
    return { kind: 'refused', why: `${author} is listed twice in the review tier list, so its rank is unclear` }
  const model = tiers.models[at + 1]
  if (model === undefined)
    return { kind: 'refused', why: `${author} is already the highest configured review tier` }
  return { kind: 'chosen', model }
}

/**
 * The flags as `claude --help` names them: `--model <model>` and
 * `--effort <level>`, the level one of `EFFORTS`. Read off the binary on
 * 15 September rather than assumed.
 */
export const claudeArgsFor = (
  chosen: ChosenAgent,
  poolAgent: PoolAgentConfig = {},
): readonly string[] => [
  ...(chosen.model === undefined ? [] : ['--model', chosen.model]),
  ...(chosen.effort === undefined ? [] : ['--effort', chosen.effort]),
  ...(poolAgent.permissionMode === undefined
    ? []
    : ['--permission-mode', poolAgent.permissionMode]),
  ...(poolAgent.settings === undefined ? [] : ['--settings', poolAgent.settings]),
]

/**
 * The kinds that sandbox `<cwd>/.git` and take `--add-dir`, so the only ones
 * handed git paths. Every other kind runs unsandboxed or has no
 * flag that grants a path, so asking git for its paths would spawn a git for
 * nothing.
 */
export const grantsGitPaths = (kind: string): boolean => kind === 'codex' || kind === 'copilot' || kind === 'agy'

/**
 * **The `--add-dir` grants for a row's own git paths, in the spelling each kind
 * takes.** `gitPaths` comes from `gitPathsFor` in `packages/runtime`, which
 * names the paths git writes to fetch and commit and never `.git` itself,
 * `config` or `hooks`; it is `[]` when the start's `cwd` is in no repository.
 * Codex takes `--add-dir <path>` and Copilot `--add-dir=<path>`; every other
 * kind gets none.
 */
export const gitGrantArgsFor = (kind: string, gitPaths: readonly string[]): readonly string[] => {
  switch (kind) {
    case 'codex':
      return gitPaths.flatMap((path) => ['--add-dir', path])
    case 'copilot':
      return gitPaths.map((path) => `--add-dir=${path}`)
    default:
      return []
  }
}

/**
 * **Git settings that keep a sandboxed agent off `.git/config`.**
 * The git paths granted to Codex and Copilot leave `config` read-only on
 * purpose, and git writes it to record a branch's upstream. Measured on
 * codex-cli 0.160.0: `git switch -c feat origin/main` exits 1 with `could not
 * lock config file .git/config`, the branch is made and `HEAD` stays where it
 * was; `git push -u` pushes and records nothing. `branch.autoSetupMerge=false`
 * stops the first from asking to track, and `push.autoSetupRemote=false` stops
 * a push from asking to record, so neither touches the file.
 *
 * **One variable, `GIT_CONFIG_PARAMETERS`, not the `GIT_CONFIG_COUNT` family.**
 * That family fails whole when a part goes missing: a `COUNT` without its
 * `KEY_0` makes every git command exit 128. A runner that filters its tools'
 * environment by name could drop a variable whose name holds `KEY`.
 * `GIT_CONFIG_PARAMETERS` is git's own format for the `-c` settings it passes
 * to a subprocess, `'key'='value'` separated by spaces.
 *
 * Absent when no git path is granted: a directory in no repository has no
 * config to protect. Added after any `GIT_CONFIG_PARAMETERS` the login already
 * set (`base`), never over it.
 *
 * What it costs the agent: a branch it makes tracks nothing, so it pushes with
 * `git push origin <branch>` (the `sandboxed-git` fragment says so).
 */
export const gitEnvFor = (
  kind: string,
  gitPaths: readonly string[],
  base: Readonly<Record<string, string>> = {},
): Readonly<Record<string, string>> | undefined => {
  if (!grantsGitPaths(kind) || gitPaths.length === 0) return undefined
  const held = base['GIT_CONFIG_PARAMETERS']
  const ours = "'branch.autoSetupMerge'='false' 'push.autoSetupRemote'='false'"
  return {
    GIT_CONFIG_PARAMETERS: held === undefined || held === '' ? ours : `${held} ${ours}`,
  }
}

/**
 * Native arguments, after Herdr's `--`, for the task runner the row selected.
 * `poolAgent` is `poolAgentFor` on the pane's pool, and only `claude` reads it.
 *
 * `gitPaths` are the paths inside the git directory of the row's own `cwd`
 * that git writes to fetch and commit (`gitPathsFor` in `packages/runtime`;
 * `[]` when `cwd` is not a repo). Codex and Copilot keep `<cwd>/.git`
 * read-only, so without the grant `git fetch` exits 255 and `git commit` exits
 * 128 in the row's own repo. Only those two take them
 * (`gitGrantArgsFor`).
 */
export const argsFor = (
  kind: string,
  chosen: ChosenAgent,
  agentRepo?: string,
  poolAgent?: PoolAgentConfig,
  gitPaths: readonly string[] = [],
): readonly string[] => {
  switch (kind) {
    case 'claude':
      return claudeArgsFor(chosen, poolAgent)
    case 'codex':
      return [
        '--approve-for-me',
        ...(agentRepo === undefined ? [] : ['--add-dir', `${agentRepo}/var`]),
        ...gitGrantArgsFor(kind, gitPaths),
        ...(chosen.model === undefined ? [] : ['-m', chosen.model]),
        ...(chosen.effort === undefined
          ? []
          : ['-c', `model_reasoning_effort="${chosen.effort}"`]),
      ]
    case 'agy':
      return [
        ...AGY_MODE_ARGS,
        ...(agentRepo === undefined ? [] : ['--add-dir', `${agentRepo}/var`]),
        ...gitGrantArgsFor('codex', gitPaths),
        ...(chosen.model === undefined ? [] : ['--model', chosen.model]),
        ...(chosen.effort === undefined ? [] : ['--effort', chosen.effort]),
      ]
    /**
     * OpenCode v2's TUI waits for the daemon to type its prompt. `run` is
     * one-shot, and its message argument has already been lost by the time the
     * daemon types into the pane. The TUI has no model flag; `runnerEnvFor`
     * selects it through `OPENCODE_CONFIG_CONTENT`.
     */
    case 'opencode':
      return ['--standalone', '--auto']
    case 'pi':
      return [
        '--provider',
        'ollama',
        ...(chosen.model === undefined ? [] : ['--model', chosen.model]),
        '--no-context-files',
      ]
    /**
     * `cursor-agent`, as https://cursor.com/docs/cli/reference/parameters
     * gives it on 24 September: `--model <model>`, and `--force` to allow
     * commands unless explicitly denied — Codex's `--approve-for-me`, since
     * nobody is at the pane to approve. It has no effort flag and no flag that
     * grants a second directory, so neither is sent: an effort would be an
     * argument it refuses, and the sentinel is written by a shell command,
     * which `--force` already allows.
     */
    case 'cursor':
      return ['--force', ...(chosen.model === undefined ? [] : ['--model', chosen.model])]
    /**
     * `copilot`, as
     * https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference
     * gives it on 24 September: `--model=MODEL`, `--effort=LEVEL` over the
     * same five levels as `EFFORTS`, `--allow-all-tools` so no tool waits on
     * an approval, and `--add-dir=PATH` for the agent repo's `var`, where the
     * sentinel goes, and for the row's own git paths — the grants Codex gets,
     * and no wider.
     */
    case 'copilot':
      return [
        '--allow-all-tools',
        ...(agentRepo === undefined ? [] : [`--add-dir=${agentRepo}/var`]),
        ...gitGrantArgsFor(kind, gitPaths),
        ...(chosen.model === undefined ? [] : [`--model=${chosen.model}`]),
        ...(chosen.effort === undefined ? [] : [`--effort=${chosen.effort}`]),
      ]
    default:
      return []
  }
}

/**
 * **What `argsFor` says that an adapter's own `start` does not.** An adapter
 * puts its base arguments and the request's model first and then appends the
 * request's `args`, so the full `argsFor` list would name `--approve-for-me`
 * and the model twice. Codex rejects that at start ("cannot be used multiple
 * times", checked against the installed binary on 13 November 2026). This is
 * the list that goes in `args`: the routed effort, the pool's permission mode
 * and settings for `claude`, and the agent repo's `var` grant and the row's
 * git paths for `codex` and `copilot`. Adapter base plus this equals
 * `argsFor`, as a test pins for every kind; a kind whose adapter already sends
 * everything gets none.
 */
export const launchArgsFor = (
  kind: string,
  chosen: ChosenAgent,
  agentRepo?: string,
  poolAgent?: PoolAgentConfig,
  gitPaths: readonly string[] = [],
): readonly string[] => {
  const routed: ChosenAgent = chosen.effort === undefined ? {} : { effort: chosen.effort }
  switch (kind) {
    case 'claude':
      return claudeArgsFor(routed, poolAgent)
    case 'codex':
    case 'copilot':
      // `argsFor` opens with the flag the adapter's base already carries.
      return argsFor(kind, routed, agentRepo, poolAgent, gitPaths).slice(1)
    case 'agy':
      return [
        ...(agentRepo === undefined ? [] : ['--add-dir', `${agentRepo}/var`]),
        ...gitGrantArgsFor('codex', gitPaths),
      ]
    default:
      return []
  }
}

/**
 * **The files a pane sources before the agent starts: `envFile`, then `settings`.**
 * Paths only; this reads no file, so `packages/deciding` stays pure. The launch
 * checks each is readable before it opens a workspace and refuses the start
 * when one is not. Empty when the agent names neither. This
 * is not pool `settings`, which `claudeArgsFor` passes as `claude --settings`.
 */
export const sourceFilesFor = (chosen: Pick<ChosenAgent, 'envFile' | 'settings'>): readonly string[] => [
  ...(chosen.envFile === undefined ? [] : [chosen.envFile]),
  ...(chosen.settings === undefined ? [] : [chosen.settings]),
]

/* ---------------------------------------------------- known runner faults -- */

/**
 * A fault that names the runner and says why it cannot start. Each has a name
 * the event and the doctor can quote.
 */
export const RUNNER_FAULT_NAMES = [
  'codex-not-found',
  'codex-not-logged-in',
  'codex-usage-limit',
  'codex-network-unreachable',
  'opencode-not-found',
  'pi-not-answering',
  'pi-heavy-job',
  'cursor-not-found',
  'copilot-not-found',
  'model-unavailable',
] as const

export type RunnerFaultName = (typeof RUNNER_FAULT_NAMES)[number]

/** Which runner kind each fault belongs to. */
export const RUNNER_FAULT_KIND: Readonly<Record<RunnerFaultName, string>> = {
  'codex-not-found': 'codex',
  'codex-not-logged-in': 'codex',
  'codex-usage-limit': 'codex',
  'codex-network-unreachable': 'codex',
  'opencode-not-found': 'opencode',
  'pi-not-answering': 'pi',
  'pi-heavy-job': 'pi',
  'cursor-not-found': 'cursor',
  'copilot-not-found': 'copilot',
  'model-unavailable': '*',
}

/** Whether the fault can be probed before starting the agent. */
export const RUNNER_FAULT_PRE_START: Readonly<Record<RunnerFaultName, boolean>> = {
  'codex-not-found': true,
  'codex-not-logged-in': true,
  'codex-usage-limit': false,
  'codex-network-unreachable': false,
  'opencode-not-found': true,
  'pi-not-answering': true,
  'pi-heavy-job': true,
  'cursor-not-found': true,
  'copilot-not-found': true,
  'model-unavailable': true,
}

/**
 * **The executable Herdr runs for a kind that has to be on `PATH`**, so the
 * daemon's pre-start probe and `doctor` look for the same name. Read out of
 * the herdr 0.8.2 binary, which maps `--kind cursor` to `cursor-agent` and
 * `--kind copilot` to `copilot`. Looking one up is `which`, never a run of it.
 */
export const RUNNER_EXECUTABLE = {
  codex: 'codex',
  opencode: 'opencode',
  cursor: 'cursor-agent',
  copilot: 'copilot',
  agy: 'agy',
} as const satisfies Partial<Record<TaskAgentKind, string>>

/**
 * The string Codex prints when usage is exhausted. Captured from Codex CLI
 * source (`codex --help` error paths): the pane text starts with this.
 */
export const CODEX_USAGE_LIMIT_TEXT = 'Usage limit reached'

export const CODEX_NETWORK_UNREACHABLE_TEXT = 'Network error'
