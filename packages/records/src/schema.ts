import { z } from 'zod'
import { CapsExceptionSchema } from './scheduler-policy.js'

const NonEmpty = z.string().min(1)
const Identifier = NonEmpty.refine((value) => value.trim() === value, 'identifier cannot have surrounding whitespace')
const Instant = z.iso.datetime({ offset: true })
const AbsolutePath = z.string().startsWith('/')
const JsonValue: z.ZodType<unknown> = z.json()
/** Providers publish their own reasoning levels. The launcher passes the selected slug through. */
export const ReasoningEffortSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/)

/** The harness names written by `positronic init` and consumed by the daemon. */
export const ConfigHarnessSchema = z.enum(['claude', 'cursor', 'copilot', 'codex', 'pi', 'opencode', 'agy'])

const ConfigPathSchema = z.string().startsWith('/')
/** A path inside the repo a row writes: relative, never climbing out with `..`, and literal (the gate compares paths, not globs). */
const RepoRelativePath = z.string().regex(
  /^(?![/\\]|[A-Za-z]:)(?!(?:.*[/\\])?\.\.(?:[/\\]|$))[^*?[\]]+$/,
  'a row path is a file or folder relative to the repo, stays inside it, and holds no glob characters',
)
const ProjectShares = z.record(NonEmpty, z.number().min(0).max(100))
const ConfigLaneShape = {
  share: ProjectShares.optional(),
  shares: ProjectShares.optional(),
  only: z.array(NonEmpty).optional(),
  selfWorkCapPct: z.number().min(0).max(100).optional(),
  name: z.string().regex(/^[a-z][a-z0-9_-]*$/),
  /** Provider pool shared by this lane and other lanes with the same name. */
  pool: z.string().min(1).optional(),
  /**
   * Tasks a run of this lane may hold at once. A weekly schedule's caps replace it for a
   * scheduled run; with neither, a lane runs one task at a time.
   */
  concurrency: z.number().int().positive().optional(),
  /**
   * Per-pool seat caps for a run of this lane, named like `pools`. A pool's seats are the
   * lower of its own `concurrency` and this cap. A weekly schedule's caps replace them.
   */
  poolCaps: z.record(z.string().min(1), z.number().int().nonnegative()).optional(),
  /**
   * The pool whose spent line ends a run of this lane. Once that pool reaches its budget, nothing
   * new starts on any pool, running tasks finish, and the run reports and ends `lane-ended`.
   * Absent, no pool ends the lane.
   */
  endsWith: z.string().min(1).optional(),
  at: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
  on: z.boolean(),
  familyCaps: z.record(z.string(), z.number().int().nonnegative()).optional(),
  weekly: z.strictObject({ template: ConfigPathSchema, queue: ConfigPathSchema }).optional(),
}
const LaneTimeSchema = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/)
const ConfigLaneSchema = z.union([
  z.strictObject({ ...ConfigLaneShape, until: LaneTimeSchema.optional(), refill: z.literal(false).optional() }),
  z.strictObject({ ...ConfigLaneShape, until: LaneTimeSchema, refill: z.literal(true) }),
])
const ConfigIntegrationBudgetSchema = z.strictObject({
  billingKind: z.enum(['subscription', 'prepaid', 'credits', 'metered', 'local']),
  amount: z.number().positive(),
  unit: z.string().min(1),
  period: z.strictObject({ startsAt: z.number().int(), endsAt: z.number().int() }),
  resetRule: z.strictObject({ previousResetAt: z.number().int(), nextResetAt: z.number().int() }),
  maxReadingAgeMs: z.number().int().positive(),
  readings: z.array(z.strictObject({
    at: z.number().int(), amount: z.number().nonnegative(), unit: z.string().min(1),
    source: z.enum(['measured', 'estimated']),
  })),
})
const ConfigIntegrationSchema = z.strictObject({
  name: z.string().regex(/^[a-z][a-z0-9_-]*$/),
  harness: ConfigHarnessSchema,
  modelFamilies: z.array(z.string().regex(/^[\w.-]+$/)),
  account: z.string().regex(/^[\w.@-]{1,64}$/).optional(),
  configRoots: z.partialRecord(ConfigHarnessSchema, ConfigPathSchema).optional(),
  budget: ConfigIntegrationBudgetSchema.optional(),
})

// The three SourceConfig readers available to a running instance.
const InstanceSource = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('path'), id: Identifier, glob: NonEmpty }),
  z.strictObject({ kind: z.literal('clock'), id: Identifier, cron: NonEmpty.regex(/^\s*\S+(?:\s+\S+){4}\s*$/) }),
  z.strictObject({
    kind: z.literal('process'), id: Identifier, command: NonEmpty,
    args: z.array(z.string()).default([]), everyMs: z.number().int().min(1000).optional(),
  }),
])

/**
 * The sole persisted instance config. `init` supplies the required identity,
 * harness, lane, and path defaults; optional daemon settings live alongside
 * them so every reader validates the same file shape.
 */
export const PositronicConfigSchema = z.strictObject({
  name: z.string().regex(/^[a-z][a-z0-9_-]{0,23}$/),
  folder: ConfigPathSchema,
  session: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/),
  chat: z.strictObject({
    harness: ConfigHarnessSchema,
    integration: z.string().optional(),
    /** The share of a night's spend the chat pane may take before every desk prompt goes to a helper. Absent means 0.35. */
    spendShare: z.number().gt(0).lte(1).optional(),
  }),
  /** Model and effort shared by the long-lived run pane and interactive chat pane. */
  run: z.strictObject({
    model: NonEmpty.default('claude-opus-5-6'),
    effort: ReasoningEffortSchema.default('high'),
  }).default({ model: 'claude-opus-5-6', effort: 'high' }),
  tasks: z.strictObject({ harnesses: z.array(ConfigHarnessSchema).min(1) }),
  lanes: z.array(ConfigLaneSchema).default([]),
  sources: z.array(InstanceSource).refine(
    sources => new Set(sources.map(source => source.id)).size === sources.length,
    'source ids must be unique',
  ).optional(),
  recall: z.union([z.boolean(), z.strictObject({ memex: z.any() })]).default(false),
  /** Written by installers and upgrades that no longer generate a 1% seed placeholder. */
  seedCeilingVersion: z.literal(1).optional(),
  // Keep the config default aligned with WINDOW_CEILING_PCT in the decision core.
  seeds: z.strictObject({ rate: z.number().positive(), ceiling: z.number().nonnegative() }).default({ rate: 1, ceiling: 85 }),
  // Old installations predate new harness roots. Keep the complete runtime
  // type for callers while accepting those older on-disk maps.
  roots: z.partialRecord(ConfigHarnessSchema, ConfigPathSchema)
    .transform((roots) => roots as Record<z.infer<typeof ConfigHarnessSchema>, string>),
  runtime: ConfigPathSchema.optional(),
  integrations: z.array(ConfigIntegrationSchema).optional(),
  /** Detailed decision settings remain typed by the deciding package's components. */
  pools: z.any().optional(),
  taskAgents: z.any().optional(),
  reviewTiers: z.any().optional(),
  /**
   * The merge policy by GitHub `owner/name`. A repository this block does
   * not name is never merged by the daemon.
   */
  merge: z.record(z.string().regex(/^[\w.-]+\/[\w.-]+$/, 'A merge key is a GitHub owner/name.'), z.enum(['on-green', 'after-review'])).optional(),
  /** Live supervision's step-up gate; absent means Fable stays off. */
  supervision: z.strictObject({
    fable: z.strictObject({ enabled: z.boolean().default(false) }).default({ enabled: false }),
  }).optional(),
  scope: z.strictObject({ repos: z.array(ConfigPathSchema).min(1), recall: ConfigPathSchema, vault: ConfigPathSchema }),
  /**
   * Task folders the person trusts for harnesses whose own trust check is not
   * recorded (Cursor, Copilot, OpenCode, Pi). The daemon holds such a row at
   * claim unless its folder is the instance folder or listed here, exactly.
   */
  trustedFolders: z.array(ConfigPathSchema).optional(),
  /** The machines agents may start on; typed and checked by the hosts package. Absent means this machine only. */
  hosts: z.any().optional(),
  /**
   * The command another agent runs to ask this instance something, one argument
   * per entry, with `{sender}`, `{kind}` and `{text}` slots. Absent, the asking
   * skill sends through `positronic contact`.
   */
  askRoute: z.array(z.string()).min(1).optional(),
  /**
   * What prompts carry besides their own text: `task` opens every task prompt (an adopted
   * instance's done contract lives here), `fragments` holds the named blocks a row's `fragments`
   * select, `assistant` opens every prompt to the run pane, and `skills` names the instance's
   * skill for a prompt kind, which that prompt's last line tells the pane to answer with.
   */
  prompts: z.strictObject({
    task: NonEmpty.optional(),
    fragments: z.record(z.string().regex(/^[a-z][a-z0-9-]*$/), NonEmpty).optional(),
    assistant: NonEmpty.optional(),
    skills: z.record(z.string().regex(/^[a-z][a-z0-9-]*$/), NonEmpty).optional(),
  }).optional(),
}).superRefine((config, context) => {
  const names = new Set<string>()
  const starts = new Set<string>()
  for (const [index, lane] of config.lanes.entries()) {
    if (lane.share !== undefined && lane.shares !== undefined) {
      context.addIssue({ code: 'custom', path: ['lanes', index], message: 'specify either share or shares' })
    }
    if (names.has(lane.name) || starts.has(lane.at)) {
      context.addIssue({ code: 'custom', path: ['lanes', index], message: 'lane names and starts must be unique' })
    }
    names.add(lane.name)
    starts.add(lane.at)
  }
  if (config.integrations !== undefined && new Set(config.integrations.map(lane => lane.name)).size !== config.integrations.length) {
    context.addIssue({ code: 'custom', path: ['integrations'], message: 'integration names must be unique' })
  }
  if (config.chat.integration !== undefined && !config.integrations?.some(lane => lane.name === config.chat.integration && lane.configRoots?.[config.chat.harness] !== undefined)) {
    context.addIssue({ code: 'custom', path: ['chat', 'integration'], message: 'chat integration must provide its harness root' })
  }
})
export type PositronicConfig = z.infer<typeof PositronicConfigSchema>

export const OriginSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('schedule') }),
  z.strictObject({ kind: z.literal('source'), source: NonEmpty }),
  z.strictObject({ kind: z.literal('agent'), session: NonEmpty }),
  z.strictObject({ kind: z.literal('human'), via: z.enum(['chat', 'cli']), operator: z.string().min(1).optional() }),
  z.strictObject({ kind: z.literal('core'), rule: NonEmpty }),
])

export const MatcherSchema: z.ZodType<unknown> = z.lazy(() =>
  z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('any') }),
    z.strictObject({ kind: z.literal('event-kind'), is: NonEmpty }),
    z.strictObject({ kind: z.literal('field'), field: NonEmpty, equals: JsonValue }),
    z.strictObject({ kind: z.literal('all'), of: z.array(MatcherSchema) }),
  ]),
)

export const PreconditionSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('always') }),
  z.strictObject({ kind: z.literal('after'), tasks: z.array(Identifier) }),
  z.strictObject({ kind: z.literal('after-pass'), tasks: z.array(Identifier).min(1) }),
  z.strictObject({ kind: z.literal('file-exists'), glob: NonEmpty }),
  z.strictObject({
    kind: z.literal('signal'),
    source: NonEmpty,
    match: MatcherSchema,
    withinMs: z.number().int().nonnegative().optional(),
  }),
])

/**
 * The work kinds the release routing table names. A row naming any other kind
 * has no table entry, so it is refused here rather than read into a run; the
 * deciding package's table test holds the two lists equal.
 */
export const WORK_KINDS = [
  'lookup',
  'swarm',
  'research',
  'code',
  'open-code',
  'visual',
  'review',
  'supervisor',
  'helper',
  'run-pane',
] as const
export type WorkKind = (typeof WORK_KINDS)[number]

const WorkKindSchema = z.enum(WORK_KINDS)

const RoutingStepSchema = z.strictObject({ family: NonEmpty, effort: ReasoningEffortSchema })

/** A row's own answer to the routing table: a family, an effort, a step-up chain, or any of them. */
const RoutingOverrideSchema = z.strictObject({
  family: NonEmpty.optional(),
  effort: ReasoningEffortSchema.optional(),
  chain: z.array(RoutingStepSchema).optional(),
})

const RunnerConfigSchema = z.strictObject({
  kind: z.enum(['claude', 'codex', 'pi', 'cursor', 'copilot', 'opencode', 'agy']).optional(),
  model: NonEmpty.optional(),
  effort: ReasoningEffortSchema.optional(),
  pool: NonEmpty.optional(),
  arm: NonEmpty.optional(),
  role: NonEmpty.optional(),
  throttle: z.strictObject({ spendPct: z.number().min(0).max(100) }).optional(),
  waitMinutes: z.number().int().nonnegative().optional(),
  envFile: AbsolutePath.optional(),
  settings: AbsolutePath.optional(),
  env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string()).optional(),
})

export const QueueRowSchema = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/),
  budget: z.number().nonnegative(),
  minutes: z.number().positive(),
  /** Planned minutes, judged against the deadline in place of `minutes`, which stays the backstop. */
  planMinutes: z.number().positive().optional(),
  stateFile: AbsolutePath.optional(),
  lock: NonEmpty.nullable(),
  project: NonEmpty.optional(),
  lane: NonEmpty.optional(),
  selfWork: z.boolean().optional(),
  /** The row reviews or fixes a pull request, so no project share counts or holds it. */
  prFollowUp: z.boolean().optional(),
  brief: NonEmpty,
  cwd: AbsolutePath.nullable().optional(),
  class: NonEmpty.optional(),
  workKind: WorkKindSchema.optional(),
  /** The model that wrote the code a `review` row reviews; admission starts the reviewer one tier above it. */
  authorModel: NonEmpty.optional(),
  workType: NonEmpty.optional(),
  gpu: z.boolean().optional(),
  /** The row writes a large output, so the daemon holds it while free disk is under the floor. */
  largeOutput: z.boolean().optional(),
  /** Pins the row to one configured host; it waits for that host and never moves to another. */
  host: z.string().regex(/^[a-z][a-z0-9_-]{0,23}$/).optional(),
  /** Repo-relative files or folders the row writes. The daemon holds the row while an earlier row or an open pull request overlaps them. */
  paths: z.array(RepoRelativePath).min(1).optional(),
  resource: z.literal('heavy-local').optional(),
  capsException: CapsExceptionSchema.optional(),
  routingOverride: RoutingOverrideSchema.optional(),
  agent: z.union([RunnerConfigSchema, z.array(RunnerConfigSchema)]).optional(),
  pools: z.array(NonEmpty).optional(),
  fragments: z.array(NonEmpty).optional(),
  preconditions: z.array(PreconditionSchema).optional(),
})

/** A lane is a schedule switch and may be configured without a spend pool. */
const ModelFamilyDeclarationSchema = z.strictObject({
  family: NonEmpty,
  models: z.array(z.strictObject({ id: NonEmpty, version: NonEmpty.optional() })),
})

export const LaneSchema = z.strictObject({
  name: NonEmpty,
  on: z.boolean(),
  pool: NonEmpty.optional(),
  shares: ProjectShares.optional(),
  only: z.array(NonEmpty).optional(),
  modelFamilies: z.array(ModelFamilyDeclarationSchema).optional(),
  familyCaps: z.record(NonEmpty, z.number().int().nonnegative()).optional(),
  expensiveFamilies: z.array(NonEmpty).optional(),
  selfWorkCapPct: z.number().min(0).max(100).optional(),
}).superRefine((lane, context) => {
  const knownFamilies = new Set((lane.modelFamilies ?? []).map(({ family }) => family))
  for (const family of Object.keys(lane.familyCaps ?? {})) {
    if (!knownFamilies.has(family)) {
      context.addIssue({ code: 'custom', path: ['familyCaps', family], message: `unknown model family ${family}` })
    }
  }
  for (const family of lane.expensiveFamilies ?? []) {
    if (!knownFamilies.has(family)) {
      context.addIssue({ code: 'custom', path: ['expensiveFamilies'], message: `unknown model family ${family}` })
    }
  }
})

export const LaneListSchema = z.array(LaneSchema)

/** The queue rows. Lane limits are supplied separately by the caller. */
export const LaneQueueSchema = z.strictObject({
  rows: z.array(QueueRowSchema),
})

export const ProducedSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.enum(['review', 'report']), title: NonEmpty, url: z.url(), path: NonEmpty }),
  z.strictObject({ kind: z.literal('finding'), title: NonEmpty, path: NonEmpty, lead: NonEmpty }),
  // `shows` is the author's one-sentence account of the film's stills. Optional: films from
  // before it existed and from agents that never write it must still parse.
  z.strictObject({ kind: z.literal('film'), title: NonEmpty, path: NonEmpty, lead: NonEmpty, shows: NonEmpty.optional() }),
  z.strictObject({ kind: z.literal('screenshot'), title: NonEmpty, path: NonEmpty, lead: NonEmpty }),
])

/**
 * One check the agent ran against its brief before writing the sentinel. A
 * `full-flow` check names the end-to-end flow the brief required.
 */
export const CheckSchema = z.strictObject({
  kind: z.enum(['self-check', 'full-flow']),
  name: NonEmpty,
  result: z.enum(['passed', 'failed']),
  evidence: NonEmpty,
})

export const SentinelSchema = z.strictObject({
  task: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/),
  finished_at: Instant,
  elapsed_minutes: z.number().nonnegative().nullable(),
  status: z.enum(['done', 'blocked']),
  outcome: NonEmpty,
  next: z.string().nullable(),
  produced: z.array(ProducedSchema),
  /** Old files had no checks; parsing normalizes them to the canonical empty list. */
  checks: z.array(CheckSchema).default([]),
  /** A code row's unmerged pull request. The daemon files one review of it. */
  pr: NonEmpty.optional(),
  /**
   * A review row's answer. `merge` is `PASS` and `changes` is `FAIL`: an `after-pass` row waits for the
   * first, and the second files one fix row, until the pull request's rounds or time are spent.
   */
  verdict: z.enum(['PASS', 'FAIL', 'merge', 'changes']).optional(),
})

/** One row that worked on a pull request: its author, a fix, a review, or the row left for a later run. */
const ReviewRoundRowSchema = z.strictObject({
  task: Identifier,
  kind: z.enum(['code', 'fix', 'review', 'carried']),
  /** The row whose finish filed this one. */
  after: Identifier.nullable(),
  /** Minutes it ran; null until it ends. */
  minutes: z.number().nonnegative().nullable(),
  verdict: z.enum(['merge', 'changes']).optional(),
  /** What a finished review said. */
  said: NonEmpty.optional(),
})

/** The review rounds a pull request has had, kept with the pull request so no row or run starts the count again. */
export const ReviewRoundsSchema = z.strictObject({
  pr: NonEmpty,
  /** What a fix row copies from the row that opened the pull request. `minutes` is the time all the rows share. */
  author: z.strictObject({
    task: Identifier,
    minutes: z.number().positive().nullable(),
    budget: z.number().nonnegative(),
    lock: NonEmpty.nullable(),
    cwd: AbsolutePath.nullable(),
    project: NonEmpty.optional(),
    selfWork: z.boolean().optional(),
    class: NonEmpty.optional(),
    workKind: WorkKindSchema.optional(),
    agent: z.union([RunnerConfigSchema, z.array(RunnerConfigSchema)]).optional(),
    pools: z.array(NonEmpty).optional(),
    fragments: z.array(NonEmpty).optional(),
  }),
  rows: z.array(ReviewRoundRowSchema),
  /** Each time the daemon stopped the rounds. The first one leaves a row for a later run. */
  stops: z.array(z.strictObject({
    by: Identifier,
    at: Instant,
    run: NonEmpty,
    why: z.enum(['rounds', 'time', 'no-reviewer']),
    left: Identifier.nullable(),
    push: NonEmpty,
  })),
})

const RECOVERY_PROMPTS = [
  'midnight-wake', 'noon-wake', 'lane-wake', 'first-wake', 'build-recap', 'loop-crashed', 'loop-stalled',
  'orphan-adopted', 'window-exhausted', 'nothing-fits', 'feed-queue', 'resume-after-limit',
  'continue-after-limit', 'quiet-task', 'agent-blocked', 'credentials-locked', 'harness-unreachable',
  'queue-empty', 'queue-refused', 'budget-exceeded', 'instruction-uncaptured', 'recover-unknown-state', 'source-failed',
  'precondition-expired', 'task-brief', 'sentinel-refused',
] as const
const RecoveryRoutingSchema = z.strictObject({
  workKind: NonEmpty,
  model: NonEmpty,
  effort: ReasoningEffortSchema,
  source: z.enum(['table', 'override', 'step-up', 'row-agent', 'class-agent', 'default-agent']),
  chainIndex: z.number().int().nonnegative().optional(),
})
const RecoveryCommandSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('start-task'), task: Identifier, pool: NonEmpty.optional(),
    chainIndex: z.number().int().optional(), waitedSeconds: z.number().nonnegative().optional(),
    routing: RecoveryRoutingSchema.optional(),
  }),
  z.strictObject({ kind: z.literal('adopt'), task: Identifier, pane: Identifier }),
  z.strictObject({ kind: z.literal('nudge'), task: Identifier, attempt: z.union([z.literal(1), z.literal(2)]) }),
  z.strictObject({
    kind: z.literal('abandon'), task: Identifier,
    why: z.enum([
      'no-signal-past-backstop', 'pane-closed', 'agent-crashed', 'prompt-never-landed',
      'budget-exceeded', 'already-finished', 'quiet-after-nudge',
    ]),
  }),
  z.strictObject({ kind: z.literal('wake'), prompt: z.enum(RECOVERY_PROMPTS) }),
  z.strictObject({ kind: z.literal('continue'), task: Identifier, pane: Identifier }),
  z.strictObject({
    // The recovery prompt shows `at` as epoch milliseconds; an ISO instant that
    // names its time and zone is read too.
    kind: z.literal('hold-until'), at: z.union([z.number().int().nonnegative(), Instant]),
    why: z.enum(['still-working', 'window-full', 'usage-limit', 'precondition-unmet', 'lock-held', 'no-room', 'fault-backoff']),
  }),
  z.strictObject({ kind: z.literal('requeue'), tasks: z.array(Identifier) }),
  z.strictObject({ kind: z.literal('publish'), recap: NonEmpty }),
])

const RecoveryOutcomeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('recovered'), commands: z.array(RecoveryCommandSchema) }),
  z.strictObject({ kind: z.literal('stuck'), commands: z.array(RecoveryCommandSchema) }),
])

/** The control verbs. Each one acts; a verb that would only be recorded is refused. */
export const CONTROL_VERBS = ['stop', 'override-week', 'restore-week-cap', 'ground', 'unground'] as const
export type ControlVerb = (typeof CONTROL_VERBS)[number]

/**
 * A command a person or a script sends unasked. An answer to a prompt carries
 * its prompt id (ADR 0022), and only a recovery answers one: no prompt asks
 * for any of these verbs, so `promptId` stays optional here and is required on
 * the recovery below.
 */
/**
 * The line an override holds the week to: above 0, at most 100.
 * Absent is the full lift.
 */
export const OverridePctSchema = z.number().gt(0).lte(100)

const ControlCommandSchema = z.strictObject({
  kind: z.literal('control'),
  verb: z.enum(CONTROL_VERBS),
  origin: OriginSchema,
  runId: Identifier,
  promptId: NonEmpty.optional(),
  pct: OverridePctSchema.optional(),
}).refine((command) => command.pct === undefined || command.verb === 'override-week', {
  message: 'pct is only for override-week',
  path: ['pct'],
})

/**
 * **An override armed ahead of the run that takes it**.
 *
 * `positronic override-week --lane` writes one under
 * `$XDG_STATE_HOME/positronic/<instance>/armed/`, so an override said before
 * midnight is not lost for want of a run to send it to. `night` is the date a
 * lane's run id carries (`2026-11-30`), or `null` for whichever run on the
 * lane claims next, early or started by name. The claiming run logs it as
 * `week.override_set` with `origin`, so the log says who set it.
 */
export const ArmedOverrideSchema = z.strictObject({
  kind: z.literal('armed-override'),
  lane: z.string().regex(/^[a-z][a-z0-9_-]*$/),
  night: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
  armedAt: Instant,
  origin: OriginSchema,
  pct: OverridePctSchema.optional(),
})

const TaskPatchSchema = z.strictObject({
  budget: z.number().nonnegative().optional(),
  minutes: z.number().positive().optional(),
  planMinutes: z.number().positive().nullable().optional(),
  lock: NonEmpty.nullable().optional(),
  cwd: AbsolutePath.optional(),
  preconditions: z.array(PreconditionSchema).optional(),
  brief: NonEmpty.optional(),
  project: NonEmpty.nullable().optional(),
  class: NonEmpty.nullable().optional(),
  workKind: WorkKindSchema.nullable().optional(),
  authorModel: NonEmpty.nullable().optional(),
  largeOutput: z.boolean().nullable().optional(),
  paths: z.array(RepoRelativePath).min(1).nullable().optional(),
  routingOverride: RoutingOverrideSchema.nullable().optional(),
  agent: z.union([RunnerConfigSchema, z.array(RunnerConfigSchema)]).nullable().optional(),
  pools: z.array(NonEmpty).nullable().optional(),
  fragments: z.array(NonEmpty).nullable().optional(),
})

const RecoverySchema = z.strictObject({
  kind: z.literal('recovery'),
  runId: Identifier,
  promptId: NonEmpty,
  answers: NonEmpty,
  outcome: RecoveryOutcomeSchema,
})

const QueueEditSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('add'), task: QueueRowSchema, origin: OriginSchema, runId: Identifier,
    /** The run admitted this row before and a queue command took it out. It comes back on that admission. */
    returning: z.boolean().optional(),
  }),
  z.strictObject({
    kind: z.literal('amend'), task: Identifier, patch: TaskPatchSchema, origin: OriginSchema, runId: Identifier,
  }),
  z.strictObject({ kind: z.literal('drop'), task: Identifier, why: NonEmpty, origin: OriginSchema, runId: Identifier }),
  z.strictObject({ kind: z.literal('reorder'), order: z.array(Identifier), origin: OriginSchema, runId: Identifier }),
  z.strictObject({
    kind: z.literal('move'), task: Identifier, following: z.array(Identifier), top: z.boolean(),
    origin: OriginSchema, runId: Identifier,
  }),
])

const ReceiptSchema = z.strictObject({
  kind: z.literal('receipt'),
  runId: Identifier,
  recap: NonEmpty,
  receipt: z.strictObject({ kind: z.enum(['published', 'local-only']) }),
})

/** `positronic run until`: the instant after which the run starts nothing that would still be running. */
const RunUntilSchema = z.strictObject({
  kind: z.literal('run-until'),
  runId: Identifier,
  origin: OriginSchema,
  until: Instant,
})

export const ControlFileSchema = z.union([
  ControlCommandSchema,
  RunUntilSchema,
  z.strictObject({
    kind: z.literal('pool-cap-change'),
    /** A null target is applied once and logged by the next run to start. */
    runId: Identifier.nullable(),
    origin: OriginSchema,
    change: z.strictObject({
      pool: NonEmpty,
      lane: NonEmpty.optional(),
      previous: z.number().int().nonnegative(),
      next: z.number().int().nonnegative(),
    }),
  }),
  RecoverySchema,
  QueueEditSchema,
  ReceiptSchema,
])

export const ReportBackAddressSchema = z.strictObject({
  role: NonEmpty,
  instance: NonEmpty,
})

/**
 * The one lifecycle every origin shares. `done`, `failed` and `stopped` are terminal.
 */
export const WORK_ORIGINS = ['run', 'handoff', 'chat', 'ask'] as const

export const WORK_STATES = [
  'queued', 'starting', 'working', 'needs-person', 'done', 'failed', 'stopped',
] as const

const WorkCostSchema = z.strictObject({
  dollars: z.number().nonnegative().nullable(),
  tokens: z.number().int().nonnegative().nullable(),
})

/** One cost measurement taken while the work ran, oldest first. */
export const CostReadingSchema = z.strictObject({
  at: Instant,
  dollars: z.number().nonnegative().nullable(),
  tokens: z.number().int().nonnegative().nullable(),
})

/** A report-back a work record owes its return address, kept until it is delivered. */
export const ReportBackSchema = z.strictObject({
  event: z.enum(['stop', 'done', 'failed']),
  body: NonEmpty,
  at: Instant,
  deliveredAt: Instant.nullable(),
  attempts: z.number().int().nonnegative(),
})

/** A harness operation that failed, kept so the same operation can be retried. */
export const HandoffFailureSchema = z.strictObject({
  operation: z.enum(['start', 'stop', 'resume']),
  stop: NonEmpty.nullable(),
  reply: z.string().nullable(),
  reason: NonEmpty,
  at: Instant,
  attempts: z.number().int().positive(),
})

/**
 * A handoff's session on its work record. `sessionId` is null until
 * the harness returns one, so a claimed record exists before the launch.
 */
export const HandoffSessionSchema = z.strictObject({
  sessionId: NonEmpty.nullable(),
  /** Last observed startup readiness; unverified means the screen had no recorded classifier. */
  readiness: z.enum(['verified', 'unverified', 'blocked']).nullable().optional(),
  /** Launch retries of a restarted handoff must keep its owned worktree. */
  preserveWorktree: z.boolean().optional(),
  stops: z.array(NonEmpty),
  completedStops: z.array(NonEmpty),
  atStop: NonEmpty.nullable(),
  lastReply: z.string().nullable(),
  failure: HandoffFailureSchema.nullable(),
  reports: z.array(ReportBackSchema),
})

/** The ask-specific content stored with an ask-origin work record. */
export const WorkAskPartSchema = z.strictObject({
  prompt: NonEmpty,
  answer: z.string().nullable(),
})

const WorkRecordShape = z.strictObject({
  id: NonEmpty,
  origin: z.enum(WORK_ORIGINS),
  repo: AbsolutePath,
  brief: NonEmpty,
  harness: NonEmpty,
  integrationLane: NonEmpty.nullable(),
  model: z.strictObject({
    requested: NonEmpty.nullable(),
    resolved: NonEmpty.nullable(),
    resolution: z.enum(['explicit', 'configured', 'default', 'unresolved']),
  }),
  returnAddress: ReportBackAddressSchema.nullable(),
  state: z.enum(WORK_STATES),
  createdAt: Instant,
  startedAt: Instant.nullable().optional(),
  finishedAt: Instant.nullable().optional(),
  budgetMinutes: z.number().int().positive().optional(),
  budgetDollars: z.number().nonnegative().optional(),
  /** The latest cost reading, or the cost known at admission. */
  cost: WorkCostSchema,
  costReadings: z.array(CostReadingSchema).optional(),
  sentinel: NonEmpty.nullable(),
})

export const WorkRecordSchema = z.discriminatedUnion('origin', [
  WorkRecordShape.extend({ origin: z.literal('run') }),
  WorkRecordShape.extend({
    id: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/),
    origin: z.literal('handoff'),
    integrationLane: NonEmpty,
    returnAddress: ReportBackAddressSchema,
    handoff: HandoffSessionSchema,
  }),
  WorkRecordShape.extend({ origin: z.literal('chat') }),
  WorkRecordShape.extend({ origin: z.literal('ask'), ask: WorkAskPartSchema }),
])

const AskPartySchema = z.strictObject({
  instance: NonEmpty,
  session: NonEmpty,
})

export const AskSchema = z.strictObject({
  id: NonEmpty,
  promptId: NonEmpty,
  prompt: NonEmpty,
  askedAt: Instant,
  askedBy: OriginSchema,
  status: z.enum(['open', 'answered', 'refused', 'expired']),
  answer: z.string().nullable(),
  answeredAt: Instant.nullable(),
  /** An ask between instances: both parties and where the answer goes (proposal 006, items 4 and 8). */
  between: z.strictObject({
    from: AskPartySchema,
    to: AskPartySchema,
    returnTo: ReportBackAddressSchema,
    answeredBy: AskPartySchema.nullable(),
  }).optional(),
})

export const ReadingSchema = z.strictObject({
  install: z.strictObject({ agent: NonEmpty, configPath: AbsolutePath }),
  runner: z.enum(['claude', 'codex', 'pi', 'cursor', 'copilot']),
  unit: z.enum(['dollars', 'tokens', 'aic', 'percent']),
  window: NonEmpty,
  used: z.number().nullable(),
  remaining: z.number().nullable(),
  resetAt: Instant.nullable(),
  readAt: Instant,
  source: NonEmpty,
  unavailableReason: z.string().nullable(),
})

export const MachineInstanceSchema = z.strictObject({
  name: z.string().regex(/^[a-z][a-z0-9_-]{0,23}$/),
  folder: AbsolutePath,
  session: NonEmpty,
  socket: AbsolutePath,
  chatRole: NonEmpty,
  asks: z.strictObject({ from: z.array(NonEmpty) }),
})

export const InstanceListSchema = z.strictObject({
  instances: z.array(MachineInstanceSchema),
})

export const RecordSchemas = {
  queueRow: QueueRowSchema,
  laneQueue: LaneQueueSchema,
  sentinel: SentinelSchema,
  reviewRounds: ReviewRoundsSchema,
  controlFile: ControlFileSchema,
  armedOverride: ArmedOverrideSchema,
  workRecord: WorkRecordSchema,
  ask: AskSchema,
  reading: ReadingSchema,
  config: PositronicConfigSchema,
  instanceList: InstanceListSchema,
} as const

export type QueueRow = z.infer<typeof QueueRowSchema>
export type Lane = z.infer<typeof LaneSchema>
export type LaneQueue = z.infer<typeof LaneQueueSchema>
export type Sentinel = z.infer<typeof SentinelSchema>
export type ReviewRounds = z.infer<typeof ReviewRoundsSchema>
export type Produced = z.infer<typeof ProducedSchema>
export type Check = z.infer<typeof CheckSchema>
export type ControlFile = z.infer<typeof ControlFileSchema>
export type ArmedOverride = z.infer<typeof ArmedOverrideSchema>
export type ReportBackAddress = z.infer<typeof ReportBackAddressSchema>
export type WorkRecord = z.infer<typeof WorkRecordSchema>
export type WorkState = WorkRecord['state']
export type CostReading = z.infer<typeof CostReadingSchema>
export type HandoffSession = z.infer<typeof HandoffSessionSchema>
export type HandoffFailure = z.infer<typeof HandoffFailureSchema>
export type ReportBack = z.infer<typeof ReportBackSchema>
export type Ask = z.infer<typeof AskSchema>
export type Reading = z.infer<typeof ReadingSchema>
export type MachineInstance = z.infer<typeof MachineInstanceSchema>
export type InstanceList = z.infer<typeof InstanceListSchema>
