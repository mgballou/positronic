/**
 * §12.6 — the core declares, the agent repo holds.
 *
 * **The core ships no values.** It declares a schema; the agent repo supplies
 * the config; the packaged binary reads it at boot. That is the same split as
 * identity and machinery, applied to settings — and it is what lets one core
 * serve several assistants without a fork.
 *
 * The mental model is spatie/laravel-settings: a typed settings object, a
 * backing store, **migrations when the shape changes**, and an admin surface
 * that renders itself from the schema. Reading and writing the file is the
 * shell's; everything here is pure.
 */

import { z } from 'zod'
import { ReasoningEffortSchema } from '@positronic/records'
import { isInstanceName } from './names.js'

import { ConfigRefused } from './errors.js'
import { AGENT_LIFECYCLES } from './agent.js'
import { namesFor } from './names.js'
import type { FaultKind } from './fault.js'
/**
 * A value import, and the cycle it looks like is not one: `prompt.ts` takes
 * `PromptConfig` from here as `import type`, which is erased before it runs.
 */
import { LANE_WAKE_KINDS } from './lane-wake.js'
/** Same shape, same reason — the edge back from `prompt.ts` is type-only. */
import {
  HELPER_AFTER_REFUSALS,
  PROMPTS_SENT_TO_A_TASK,
  PROMPTS_SENT_TO_THE_ASSISTANT,
} from './prompt.js'
/** And again — `task-agent.ts` takes only types from here. */
import { DEFAULT_RUNNER_KIND, isMeterPool, poolAgentFor, whyModelCannotRun } from './task-agent.js'
import { CLOSE_WORKSPACES_OLDER_THAN_HOURS } from './sweep.js'
import { WEEKDAYS } from './week.js'

/* ------------------------------------------------------------ scalars -- */

const NonEmpty = z.string().min(1)

/** Five whitespace-separated fields. Parsing one is the `clock` source's job. */
export const CronExpr = NonEmpty.refine(
  (s) => s.trim().split(/\s+/).length === 5,
  'A cron expression has five fields.',
)

/** `HH:MM`, 24-hour. Governs what may **start**, never what must end (§12.6). */
export const LaneDeadline = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'A time reads as HH:MM.')

export const HexColor = z.string().regex(/^#[0-9a-fA-F]{6}$/)

/**
 * What a lane may be called. See the `lanes` field for why the set is this
 * narrow: the name is a directory, a run id and a launchd label at once, and
 * every character outside this class breaks at least one of the three.
 */
const LANE_NAME = /^[A-Za-z0-9_-]+$/

/* ------------------------------------------------------------- pieces -- */

export const LaneConfig = z
  .object({
    cron: CronExpr.describe('when the lane wakes, as five cron fields'),
    /**
     * **M6-01 — a lane with no cutoff had to lie with `23:59`.**
     *
     * `LaneDeadline` was required, so `noon.until: "23:59"` said *this lane stops
     * starting work a minute before midnight* when what was meant was *this lane
     * has no cutoff at all* (decision 64). `null` is that second thing, and every
     * consumer reads it as a deadline never reached.
     *
     * No migration. The config stays at version 1 (M5.5 decision 1) because
     * `23:59` still parses and still means what it meant.
     */
    until: z
      .union([LaneDeadline, z.null()])
      .describe(
        'HH:MM after which the lane starts nothing new; null means the lane has no cutoff',
      ),
    concurrency: z
      .number()
      .int()
      .positive()
      .describe('how many tasks the lane may have running at once'),
    /**
     * **F-47 — whether an emptied queue is a question or an ending.**
     *
     * His rule, 25 August: *"a run refilling itself is toggleable, and needs a
     * cutoff. overnight runs always refill themselves and the cutoff should be
     * timed around what was previously said."*
     *
     * On, the run asks `queue-empty` when nothing is left to start, which is how
     * a night keeps going: work arrives, finishes, and more is asked for. Off,
     * an emptied queue is the run finishing and it goes straight to reporting.
     *
     * **`until` is the cutoff and it needs no second field.** §6.5 already makes
     * the deadline govern what may *start*, and refilling is starting. So an
     * overnight lane refills all night and stops asking at `08:00`, and the
     * recap is written then against what finished, listing what is still going.
     *
     * Six probe runs in a row asked and got the same answer, because a run
     * scoped to a fixed set of tasks has nothing to refill with. Those set it
     * off.
     */
    refill: z
      .boolean()
      .default(false)
      .describe('ask for more work when the queue empties, until the lane deadline'),
    /**
     * **The planned half of the weekly override.**
     *
     * A lane armed to spend past its day's share of the seven-day window —
     * *"if override is on, then things can continue to run forward as much as
     * time allows"*. It suspends `budget.week`'s cap and nothing else: the
     * five-hour ceiling, the lane's own cutoff and its concurrency are
     * different limits about different things.
     *
     * **This is the half that cannot answer a night already running**, because
     * `seedFrom` freezes a lane's settings into the run seed when the run is
     * claimed. The live half is a `week.override_set` event from the control
     * drop. Both exist because the two questions are different: *should this
     * lane normally spend past the cap* is a decision about the lane, and *let
     * tonight through* is a decision about tonight.
     */
    weekOverride: z
      .boolean()
      .default(false)
      .describe('arm this lane to spend past its day of the seven-day window'),
    /**
     * **Which wake this lane sends, when its own name is not the answer.**
     *
     * Absent is the ordinary case and it means *work it out*: `wakeFor` takes
     * the prompt named after the lane for `midnight` and `noon`, and
     * `lane-wake` for every other name. So a config written before this field
     * still loads and still means what it meant, and a config that declares
     * `evening` is no longer refused for having a name this package does not
     * know.
     *
     * It is here for the lane that wants one of the two named prompts under a
     * different name — an install whose overnight lane is called `overnight`
     * and wants the night's own prose rather than the generic one. Optional
     * rather than defaulted because the default depends on the key, and a zod
     * default cannot see the key it is under.
     */
    wake: z
      .enum(LANE_WAKE_KINDS)
      .optional()
      .describe('which wake prompt this lane sends; absent takes the one named after it'),
    /**
     * **A lane's own cap for each inference pool.**
     *
     * `pools.<name>.concurrency` is one number for the whole install, so noon
     * and night could not differ: Codex cannot reach its service through the
     * work VPN by day, and nothing could say `codex: 0` for noon alone. A
     * pool named here takes this cap in place of the global one; a pool not
     * named keeps the global cap. `0` is allowed and means the lane starts no
     * row on that pool; the row waits and is never refused. A pool under a
     * parent is also bound by the parent's cap in this lane.
     *
     * Absent means every pool keeps its global cap, so a config written before
     * this field reads as it did. `seedFrom` folds it into the run's pools at
     * claim time, so it cannot reach a run already going.
     */
    pools: z
      .record(NonEmpty, z.number().int().nonnegative())
      .optional()
      .describe('per-pool concurrency caps for this lane; 0 starts nothing on that pool'),
    /**
     * **The pool whose line ends this lane, on every pool.**
     *
     * Rows from other pools run beside this pool's rows in the same run. When
     * this pool hits its line, nothing new starts on any pool; every live row
     * finishes, and then the recap is written.
     *
     * Absent is today's behavior, and the night lane needs it: a pool spent
     * holds only the rows whose chain lands there, and a row bound for another
     * pool starts. Set to a pool's name, that pool being spent (its budget, an
     * ancestor's, or the Claude week for `claude`) starts nothing on any pool.
     * Rows already running finish, and the run reports by the ordinary rule.
     *
     * `seedFrom` freezes it into the run seed with the rest of the lane's
     * settings, so editing it does not reach a run already claimed. A line
     * written before this field carries none, and nothing folds it.
     */
    endsWith: NonEmpty.optional().describe(
      'name of the pool whose spent line starts nothing new on any pool; absent ends nothing',
    ),
    /**
     * **What this lane is for, in a line, said to the agent when it wakes.**
     *
     * The noon wake told every run on its lane *"This lane changes how you work
     * and nothing else"*, and on 27 September that was the first sentence of a
     * run armed for project work. A lane's purpose is a fact about the lane, so
     * it is declared with the rest of the lane and frozen into the plan at
     * claim, like `wake`.
     *
     * Absent is the wake's own sentence (`PURPOSE_UNSTATED` in `prompt.ts`), so
     * a config written before this field reads the prompt it always did. One
     * line, because it sits inside a paragraph of the wake.
     */
    purpose: z
      .string()
      .trim()
      .min(1, 'A purpose is a sentence; leave the key out to keep the default.')
      .regex(/^[^\r\n]*$/, 'A purpose is one line.')
      .optional()
      .describe("what this lane is for, in one line; absent keeps the wake's own sentence"),
  })
  .refine((lane) => !(lane.refill && lane.until === null), {
    /**
     * **M6-01 — refilling with no cutoff is a run that never stops asking.**
     *
     * `refill` leans on `until` and says so in its own doc comment: the deadline
     * governs what may *start*, and refilling is starting. Give it nothing to
     * lean on and `mayRefill` is true at every tick forever — the run asks
     * `queue-empty`, gets more work, and never reaches `reporting`. The two
     * fields are settable apart, so the pair has to be checked together.
     *
     * It is refused at load, in the second the config is read, rather than at
     * 4am when the night is already spending on it.
     */
    path: ['until'],
    error: 'A lane that refills needs a cutoff; set until, or set refill to false.',
  })

/** §6.5 — the five sources that ship with M3. A sixth is a data change here. */
export const SourceConfig = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('clock'), id: NonEmpty, cron: CronExpr }),
  z.object({ kind: z.literal('queue-dir'), id: NonEmpty, dir: NonEmpty }),
  z.object({ kind: z.literal('path'), id: NonEmpty, glob: NonEmpty }),
  z.object({
    kind: z.literal('process'),
    id: NonEmpty,
    command: NonEmpty,
    args: z.array(z.string()).default([]),
    /**
     * Run the command again this long after each exit, and emit each reading.
     * Absent, the source runs once and is spent, as it always has. A `signal`
     * precondition with `withinMs` is what reads the cadence; set the window
     * longer than this plus the command's own run time, or the gate closes
     * between readings. A second is the floor, so a typo cannot fork a
     * process a millisecond all night.
     */
    everyMs: z
      .number()
      .int()
      .min(1_000)
      .optional()
      .describe('re-run the command this many ms after each exit; absent runs it once'),
  }),
  z.object({ kind: z.literal('sentinel'), id: NonEmpty, dir: NonEmpty }),
])

/**
 * §6.1's recovery table, as config. *"A 3am escalation may widen a retry
 * budget; it may not change how retries work."*
 */
export const RecoveryConfig = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('escalate') }),
  z.object({
    kind: z.literal('retry'),
    everyMs: z.number().int().positive(),
    upTo: z.number().int().positive(),
  }),
  z.object({
    kind: z.literal('retry-then-escalate'),
    everyMs: z.number().int().positive(),
    upTo: z.number().int().positive(),
  }),
])

export const FAULT_KINDS = [
  'harness-unreachable',
  'workspace-locked',
  'workspace-contended',
  'credentials-locked',
  'append-failed',
  'budget-exceeded',
  'status-line-unparseable',
  'control-malformed',
  'agent-busy',
  'agent-blocked',
  'agent-start-refused',
  'source-dead',
  'sentinel-unreadable',
  'unknown',
] as const satisfies readonly FaultKind[]

/**
 * The agent repo's own coordination lock, declared so the daemon can join it.
 *
 * §12 is flat that the agent repo keeps its own scripts and the daemon
 * replaces none of them. the first instance's `scripts/refresh.sh` has taken
 * `var/.repo.lock` since before this daemon existed, and on 25 August the two
 * of them wrote to the same index anyway, because nothing told the daemon the
 * lock was there. This is what tells it: a path, and the three numbers that
 * make the handshake mean the same thing on both sides.
 *
 * **The defaults are `refresh.sh`'s own**, and changing them here changes only
 * this side of a two-sided agreement — which is a way to reintroduce the
 * collision, not a tuning knob. Absent means the repo has no second writer.
 */
export const WorkspaceLockConfig = z.object({
  dir: NonEmpty.describe(
    'the lock directory, taken with mkdir before a git write. Relative to the agent repo, or absolute',
  ),
  waitMs: z
    .number()
    .int()
    .positive()
    .default(120_000)
    .describe('how long to wait for a held lock before skipping the write'),
  pollMs: z
    .number()
    .int()
    .positive()
    .default(10_000)
    .describe('how long between passes at a held lock'),
  staleMs: z
    .number()
    .int()
    .positive()
    .default(900_000)
    .describe('older than this and the holder crashed, so the lock is taken'),
  refreshMs: z
    .number()
    .int()
    .positive()
    .default(30_000)
    .describe('how often to touch a lock this daemon holds, so it never reads as stale'),
})

/**
 * The other CLIs memex can index besides Claude. Their transcript paths are
 * fixed under `$HOME`, so turning one on reads every session of that CLI on the
 * machine; a scoped assistant keeps the list empty.
 */
export const MEMEX_CLIS = [
  'codex',
  'opencode',
  'cursor',
  'pi',
  'omp',
  'openclaw',
  'copilot',
] as const
export type MemexCli = (typeof MEMEX_CLIS)[number]

/** A path launchd and memex can use as written, or one under the home directory. */
const HomePath = NonEmpty.refine((s) => s.startsWith('/') || s.startsWith('~/'), {
  message: 'An absolute path, or one starting ~/.',
})

/**
 * **One memex index for this assistant, and only the transcripts it may read.**
 *
 * memex reads `<root>/config.toml` and nothing under `~/.memex` when it is
 * given `--root`, so two roots are two indexes that share nothing. Scope is
 * built into the index rather than checked at search time: an index holding
 * only in-scope sessions cannot leak the others, whoever calls memex on it.
 *
 * memex has no include filter, so `projects` and `since` are enforced by a
 * scope directory of hardlinks that `recall sync` rebuilds before each index
 * run. Absent both, the whole `claude` directory is indexed.
 *
 * Absent block means the machine's default index, `~/.memex`, which is what
 * every config written before this block said by saying nothing.
 */
export const RecallMemexConfig = z.object({
  root: HomePath.describe('the memex data directory: config.toml, index, vectors, logs'),
  binary: NonEmpty.optional().describe('the memex executable path or a command available on PATH'),
  label: NonEmpty.optional().describe(
    `the launchd label of the index job; ${namesFor('<name>').recallIndexJobLabel} when unset`,
  ),
  claude: HomePath.describe('the Claude projects/ directory this assistant may read'),
  clis: z
    .array(z.enum(MEMEX_CLIS))
    .default([])
    .describe('other CLIs to index; each reads every session of that CLI on the machine'),
  projects: z
    .array(NonEmpty)
    .optional()
    .describe('the projects, by the last part of a session cwd, this assistant may read'),
  clientTags: z
    .record(NonEmpty, NonEmpty)
    .optional()
    .describe('client tags keyed by memex project name or exact source_path; requires memex 0.32 or later'),
  shared: z
    .array(NonEmpty)
    .optional()
    .describe('project names or exact memex source_path values explicitly shared with every client; requires memex 0.32 or later'),
  since: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'A date, YYYY-MM-DD.')
    .optional()
    .describe('the earliest day a session may have started on'),
  exclude: z
    .array(NonEmpty)
    .default([])
    .describe('transcript path globs never indexed, written to config.toml as exclude_paths'),
  embeddings: z.boolean().default(true).describe('whether the index keeps vectors'),
  modelCache: HomePath.optional().describe(
    'an embedding model cache to share with another root; the job and every search set FASTEMBED_CACHE_DIR and HF_HOME to it. Unset, the root keeps its own',
  ),
  schedule: z.object({
    every: z.custom<'day' | 'week'>((value) => value === 'day' || value === 'week', {
      message: 'Hourly recall index schedules are not supported; choose day or week',
    }),
    hour: z.number().int().min(0).max(23),
    minute: z.number().int().min(0).max(59).optional(),
    weekday: z.number().int().min(0).max(6).optional(),
  }).strict().superRefine((schedule, context) => {
    if (schedule.every === 'day' && schedule.weekday !== undefined) {
      context.addIssue({ code: 'custom', message: 'weekday is only valid for a weekly recall index schedule', path: ['weekday'] })
    }
  }).default({ every: 'day', hour: 18 }).describe('when the recall index runs; an unset minute is derived from the label'),
})
export type RecallMemexConfig = z.infer<typeof RecallMemexConfig>

export const RecallConfig = z.object({ memex: RecallMemexConfig })

/** §12.7 — no hardcoded palette anywhere in the UI; every colour is a token. */
export const UiTheme = z.object({
  palette: z.record(NonEmpty, HexColor),
  fonts: z.object({ display: NonEmpty, body: NonEmpty, mono: NonEmpty }),
  radius: z.number().nonnegative(),
  density: z.enum(['comfortable', 'compact']),
})

/**
 * §7 row 27 wants the output-filter rule in every prompt an agent is sent, and
 * §12.6 forbids the core shipping a value. M1-10 gave `RenderedPrompt` a seat
 * for a preamble and recorded that nothing declared it. This declares it.
 *
 * **Split by reader, because the two readers already hold different rules.**
 * `task` reaches the prompts in `PROMPTS_SENT_TO_A_TASK` and `assistant` every
 * other kind, the desk's and the helpers'. A string reaches both, so a task
 * agent's rulebook lands on every desk prompt too, where the desk's own
 * `CLAUDE.md` already says it; the agent repo paid 2,917 characters a prompt
 * that way until 27 September. `init` writes the split form, and `doctor`
 * notes a long string. The string stays valid: a config written before the
 * split, and the template, still carry one.
 */
export const PromptPreamble = z.union([
  z.string(),
  z.object({
    task: z
      .string()
      .default('')
      .describe(`what a task agent is sent first: ${PROMPTS_SENT_TO_A_TASK.join(', ')}`),
    assistant: z
      .string()
      .default('')
      .describe(
        `what the assistant is sent first, on the other ${PROMPTS_SENT_TO_THE_ASSISTANT.length} prompt kinds`,
      ),
  }),
])

export type PromptPreamble = z.infer<typeof PromptPreamble>

/**
 * **How a recap is delivered, which is a repository's policy and not the
 * core's.** `publish` is the behavior before the key existed; `local` is a
 * repository that keeps its recaps to itself. `recapTemplate` in `prompt.ts`
 * turns the choice into the text `build-recap` leads with.
 */
export const RECAP_DELIVERIES = ['publish', 'local'] as const
export type RecapDelivery = (typeof RECAP_DELIVERIES)[number]

export const PromptConfig = z.object({
  /** A string keeps the pre-recipient config working for both readers. */
  preamble: PromptPreamble.default(''),
  /**
   * The situational blocks, keyed by the condition that sends each one — the
   * same seat the preamble is, for rules only some prompts need. The core
   * chooses which a prompt carries (`fragmentsFor` in `prompt.ts`); this holds
   * only the text.
   *
   * Absent is every prompt carrying none, which is the behavior before this
   * field and is what an install with no blocks wants. A key with no entry
   * here is never sent, whatever asks for it: a missing block is a rule one
   * agent did not read, and sending everything is the state the key exists to
   * leave.
   *
   * Optional rather than defaulted, because a `RunPlan` carries this object
   * and twenty tests build one by hand — see `CLAUDE.md` on widely built
   * types. A plan built before this field carries none, which sends none.
   */
  fragments: z.record(NonEmpty, NonEmpty).optional(),
  /**
   * §5.3 — the template-to-skill mapping is **config**, checked at install time
   * by `doctor` against `<agent.repo>/.claude/skills/`, never at build time.
   *
   * **M6 §1 — the map is what routes, so the runtime reads it.** It used to be
   * read by nothing but `doctor`: `render()` never saw it, the pane picked a
   * skill by inference, and a map `doctor` blessed described nothing. `render`
   * takes the skill for the kind now and names it in the directive, which is
   * what makes the check worth passing.
   */
  skills: z.record(NonEmpty, NonEmpty).default({}),
  /**
   * **Which receipt the recap prompt leads with.** `build-recap` opened with
   * *"Publish it"* for every repository, and the one this was built against
   * keeps its recaps as local vault pages by its own decision — so every recap
   * began with an instruction it had ruled out.
   *
   * Under `prompts` rather than beside it because both renderers of the recap
   * — `#wake` and `AgentPublisher` — are handed this object and nothing else of
   * the config, so the policy reaches both with no new seam.
   *
   * Optional rather than defaulted, for the reason `fragments` is: a `RunPlan`
   * carries this object and many tests build one by hand. Absent is `publish`,
   * which is the prompt before this key existed.
   */
  recap: z
    .object({
      deliver: z
        .enum(RECAP_DELIVERIES)
        .default('publish')
        .describe('publish the recap and return its link, or keep it local'),
    })
    .optional(),
})

export type PromptConfig = z.infer<typeof PromptConfig>

/**
 * F-05 — the values the daemon needs that `ConfigV1` did not declare.
 *
 * M3 and M5 both recorded them as a gap: they lived in a `Tuning` record in
 * the daemon's wiring with documented defaults, and three of them were
 * readable from the environment only because M4 could not attack a
 * thirty-minute threshold otherwise. M5 said moving them meant minting version
 * 2 and a `1 → 2` migration.
 *
 * **It does not, and that was his call.** Nothing has consumed this schema —
 * no installs, no consumers, one machine — so there is no shape to migrate
 * *from*. Every field below has the default `tuningFrom` already used, so a
 * config written before this still loads and still means what it meant. That
 * is what makes this an addition rather than a version.
 *
 * `taskKind` is a plain string here on purpose. The adapter brands it at the
 * seam, where a claim about what kind of agent exists belongs.
 */
export const TuningConfig = z.object({
  tick: z
    .number()
    .int()
    .positive()
    .default(15_000)
    .describe('how often the loop runs, in milliseconds'),
  /**
   * §7 rows 25 and 28. **Not** the tick — conflating the two made the daemon
   * poll for sentinels every thirty minutes, so a task that finished at 00:05
   * went unnoticed until 00:35 and the window burned. Found at M3-17 by
   * running it.
   */
  stallAfter: z
    .number()
    .int()
    .positive()
    .default(1_800_000)
    .describe(
      'a gap this long at the tail of the log means the machine slept, in milliseconds',
    ),
  idleSpan: z
    .number()
    .int()
    .positive()
    .default(1_200_000)
    .describe(
      'how long a task may show no signal before the backstop applies, in milliseconds',
    ),
  /**
   * M4-09 measured this outrunning the socket timeout, so the budget could
   * never be spent and a slow agent read as a dead harness — closing the
   * workspace of the agent that was starting. F-08 makes the socket follow
   * this value; the value belongs here.
   */
  startupTimeout: z
    .number()
    .int()
    .positive()
    .default(60_000)
    .describe('how long a started agent has to become ready for input, in milliseconds'),
  /**
   * §6.4's drop, scanned this often. Far shorter than a tick on purpose: an
   * escalation answered at 03:01 must not wait for 03:30 to be read.
   */
  controlPoll: z
    .number()
    .int()
    .positive()
    .default(2_000)
    .describe('how often the control directory is scanned, in milliseconds'),
  /**
   * How many times a start retries while a fresh pane's shell is still coming
   * up, and how long it waits between tries.
   *
   * These were literals in `DEFAULT_TUNING` and reachable from no config, so
   * when the first launchd run lost the race there was no way to widen the
   * budget without a release — which is the one thing §12.6 exists to prevent.
   * Shipped default was 6 at 400ms, or 2.4 seconds; the machine needed three.
   * The default is wider now and the value is yours either way.
   */
  paneBusyRetries: z
    .number()
    .int()
    .positive()
    .default(12)
    .describe('how many times a start retries while a fresh pane is still coming up'),
  paneBusyPauseMs: z
    .number()
    .int()
    .positive()
    .default(500)
    .describe('how long a start waits between those tries, in milliseconds'),
  recapWait: z
    .number()
    .int()
    .positive()
    .default(600_000)
    .describe('how long Reporting holds for the recap link before ending the run, in ms'),
  /**
   * How many refusals from the standing desk send the next attempt to a helper
   * instead. `HELPER_AFTER_REFUSALS` is the shipped default and `prompt.ts`
   * carries the argument for its value; **zero turns the route off**, which is
   * why this is `nonnegative` where its neighbours are `positive`.
   *
   * It is here rather than a literal for the reason `paneBusyRetries` is: the
   * night this was written for is the night nobody can ship a release during,
   * and §12.6's line is that a 3am escalation may widen a budget and may not
   * change how the budget works.
   */
  helperAfterRefusals: z
    .number()
    .int()
    .nonnegative()
    .default(HELPER_AFTER_REFUSALS)
    .describe('desk refusals after which a prompt goes to a helper; 0 never reroutes'),
  /**
   * **Absent follows `agent.kind`, and only then `claude`** — `taskKindOf` is
   * the one reader. This carried a schema default of `'claude'`, so a config
   * whose desk ran Cursor would still open every task on the Claude CLI, on the
   * login the herdr server was started with (29 September). `init` writes
   * none, and drops a template's, so the agent kind decides; a class that
   * should run elsewhere names its runner in `taskAgents`. A config written
   * before this may carry `'claude'` here, and `doctor` names it when that is
   * not the agent kind.
   */
  taskKind: NonEmpty.optional().describe(
    'what kind of coding agent a task gets; absent means agent.kind, then claude',
  ),
  transcriptRoot: z
    .string()
    .default('')
    .describe(
      "§5.8 — where the transcripts are; empty means agent.env's CLAUDE_CONFIG_DIR, then $HOME/.claude, plus /projects",
    ),
})

/** What Claude's own launcher accepts. Other runners can publish different levels. */
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
export type Effort = z.infer<typeof ReasoningEffortSchema>
export const isClaudeEffort = (effort: Effort): boolean => EFFORTS.some((level) => level === effort)

/**
 * The task runners this config may select; Herdr owns the wider machine list.
 * Each is a `--kind` that `herdr agent start` accepts in 0.8.2, which runs the
 * kind's own executable — `cursor-agent` for `cursor`, `copilot` for `copilot`
 * — so a new kind here needs no new harness.
 */
export const TASK_AGENT_KINDS = [
  'claude',
  'codex',
  'pi',
  'cursor',
  'copilot',
  'opencode',
  'agy',
] as const
export type TaskAgentKind = (typeof TASK_AGENT_KINDS)[number]

/**
 * **Environment a runner's pane starts with**, handed to herdr's
 * `workspace.create` rather than typed, so nothing lands in scrollback.
 * Verified against herdr 0.8.2 on 30 September: a workspace created with
 * `env: {CLAUDE_CONFIG_DIR: ...}` answered `echo $CLAUDE_CONFIG_DIR` with it.
 *
 * What it is for is naming a login: `CLAUDE_CONFIG_DIR` picks which Claude
 * account a pane spends. Without it a pane inherits whatever environment its
 * herdr session was started with. Plain values, and never a secret — a key
 * belongs in `envFile`, which travels as a path.
 */
export const RunnerEnv = z
  .record(
    z
      .string()
      .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'An environment variable name is a shell name.'),
    z.string(),
  )
  .describe(
    "variables set in the runner's pane before the agent starts, such as CLAUDE_CONFIG_DIR",
  )
export type RunnerEnv = z.infer<typeof RunnerEnv>

/**
 * **The variables that say which account a runner's pane spends**, per kind.
 * `init` records these from the pane it runs in as `agent.env`, the way it
 * records the herdr session from `HERDR_SOCKET_PATH`, so an install typed in
 * the assistant's own pane keeps that pane's login. A kind with none listed
 * has no login variable this repo knows of, and records nothing.
 */
export const LOGIN_ENV: Readonly<Record<TaskAgentKind, readonly string[]>> = {
  claude: ['CLAUDE_CONFIG_DIR', 'CLAUDE_STATUSLINE_DIR'],
  codex: ['CODEX_HOME'],
  cursor: [],
  copilot: [],
  pi: [],
  opencode: [],
  agy: [],
}

/**
 * **The runner a helper starts on, when it is not the assistant's own.** The
 * fields a task runner uses to choose an executable and a login, and none of
 * the ones that pace or route a task — a helper takes no pool, no arm and no
 * seat.
 */
export const HelperRunnerConfig = z.strictObject({
  kind: z
    .enum(TASK_AGENT_KINDS)
    .optional()
    .describe('the runner; absent means agent.kind, then claude'),
  model: NonEmpty.optional().describe(
    'the model a helper starts on; absent, a claude helper reads helper.model',
  ),
  envFile: z
    .string()
    .startsWith('/', 'An env file is an absolute path.')
    .optional()
    .describe('a file the pane sources before the helper starts'),
  settings: z
    .string()
    .startsWith('/', 'A settings file is an absolute path.')
    .optional()
    .describe('a settings file the pane sources before the helper starts'),
  env: RunnerEnv.optional().describe(
    "variables the helper's pane starts with; absent on the assistant's own kind means agent.env",
  ),
})
export type HelperRunnerConfig = z.infer<typeof HelperRunnerConfig>

/**
 * Short-lived prompt helpers are independent of task runner/model selection.
 *
 * **A helper starts on the integration the assistant runs on**, unless
 * `runner` points it at another. `supervise` opened every helper as
 * `kind: 'claude'` with nothing but arguments, so a Cursor assistant's helper
 * was a Claude pane on whatever login the herdr server held (29 September).
 * The kind is now `runner.kind`, then `agent.kind`, then `claude`, and the
 * login is `runner.env`, then `agent.env` on the assistant's own kind
 * (`helperStartFor`).
 *
 * **`model` and `contextWindow` are read only for a Claude helper**, and the
 * model is refused at load when the `claude` runner cannot start it — the
 * pairing `whyModelCannotRun` checks on a queue row. Before the adversarial
 * review of 24 September (row 32) nothing did: `model: 'gpt-6-luna'` loaded
 * cleanly and every helper start that night would have been a 400, on the
 * route a busy desk takes. `runner.model` is checked against the helper's
 * resolved kind by `validateHelperRunner`, which can see `agent.kind`.
 */
export const HelperConfig = z
  .strictObject({
    model: NonEmpty.default('claude-sonnet-5-6').describe(
      'Claude model for mechanical prompt helpers, read only when the helper runs claude',
    ),
    contextWindow: z
      .enum(['200k', '1m'])
      .default('200k')
      .describe('helper context window; 200k disables extended context'),
    runner: HelperRunnerConfig.optional().describe(
      "the helper's own runner; absent means the assistant's own kind and login",
    ),
  })
  .superRefine((helper, ctx) => {
    const why = whyModelCannotRun({ kind: 'claude', model: helper.model })
    if (why !== null) ctx.addIssue({ code: 'custom', path: ['model'], message: why })
  })
export type HelperConfig = z.infer<typeof HelperConfig>

export const ARM_UNITS = ['usd', 'aic', 'percent', 'seat'] as const
export type ArmUnit = (typeof ARM_UNITS)[number]

const ArmMeter = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('http'),
    endpoint: z.url(),
    credential: NonEmpty,
  }),
  z.strictObject({ kind: z.literal('status-command'), command: NonEmpty }),
  z.strictObject({ kind: z.literal('ledger'), path: NonEmpty }),
])

const ArmWindow = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('calendar-week'),
    weekday: z.enum(WEEKDAYS),
    at: z.string().regex(/^\d{1,2}:\d{2}$/),
    zone: NonEmpty,
  }),
  z.strictObject({
    kind: z.literal('calendar-month'),
    day: z.number().int().min(1).max(31),
    at: z.string().regex(/^\d{1,2}:\d{2}$/),
    zone: NonEmpty,
  }),
  z.strictObject({ kind: z.literal('rolling'), durationDays: z.number().int().positive() }),
  z.strictObject({ kind: z.literal('manual'), anchor: NonEmpty, zone: NonEmpty }),
  z.strictObject({ kind: z.literal('never') }),
])

const ArmQuota = z.union([
  z.strictObject({ unit: z.enum(['usd', 'aic', 'percent']), amount: z.number().nonnegative() }),
  z.strictObject({ unit: z.literal('seat') }),
])

export const ArmThrottle = z.strictObject({
  spendPct: z.number().min(0).max(100).describe('the share of the quota this arm may spend'),
})

/**
 * **The adapters an arm may name, and the only ones.** `armAdapterFor` in
 * `arm.ts` maps each to code through a registry typed over this list, so a
 * name here with no implementation there does not compile, and a name in a
 * config that is not here is refused at load rather than found at 3am as a
 * `runner.skipped` with `model-unavailable`.
 *
 * - **static**: the arm declares its models in `capabilities`, and discovery
 *   reads that list back.
 * - **legacy-window**: the arm `migrateLegacyBudgetArm` writes for a config
 *   that predates `arms`. Its window is read by the status line as it always
 *   was; for discovery it is static, so a config that has only this arm loads
 *   exactly as it did.
 *
 * A dynamic adapter that asks a vendor for its model list is a new name here
 * and a new entry in the registry.
 */
export const ARM_ADAPTERS = ['static', 'legacy-window'] as const
export type ArmAdapterName = (typeof ARM_ADAPTERS)[number]

/**
 * **One model an arm can start, and the roles it serves.** The list is in
 * priority order: a role resolves to the first unblocked entry that names it.
 * `blocked` keeps a model in the declaration while nothing may start on it.
 */
export const ModelCapabilityConfig = z.strictObject({
  id: NonEmpty.describe('the model id a runner is started on'),
  roles: z.array(NonEmpty).describe('the roles this model serves'),
  blocked: z.boolean().optional().describe('declared, but nothing may start on it'),
})

/**
 * The adapters whose discovery is the declared `capabilities` list and nothing
 * else, so a role missing from it is missing for good. A dynamic adapter stays
 * out of this set: what it discovers is not known at load.
 */
const STATIC_ARM_ADAPTERS: ReadonlySet<ArmAdapterName> = new Set(['static', 'legacy-window'])

export const ArmConfig = z.strictObject({
  adapter: z.enum(ARM_ADAPTERS).describe('the code that reads and discovers this arm'),
  /**
   * The static declaration a `static` adapter hands back as its discovery.
   * Absent is an empty list, which is what every arm written before this field
   * declared, so a role link on it resolves to nothing, as it did.
   */
  capabilities: z
    .array(ModelCapabilityConfig)
    .optional()
    .describe('the models this arm can start, first choice first'),
  meter: ArmMeter,
  quota: ArmQuota,
  window: ArmWindow,
  throttle: ArmThrottle,
})
export type ArmConfig = z.infer<typeof ArmConfig>
const isStaticArm = (arm: ArmConfig): boolean => STATIC_ARM_ADAPTERS.has(arm.adapter)
export type ArmThrottleConfig = z.infer<typeof ArmThrottle>
export const ArmsConfig = z.record(NonEmpty, ArmConfig)
export type ArmsConfig = z.infer<typeof ArmsConfig>

/**
 * **A pool's budget shape — percentage window, flat seat, or metered.**
 *
 * A percentage cannot express a seat or a meter, and a seat has nothing to
 * pace against. Three shapes, not four copies of one.
 *
 * - **window**: a percentage ceiling on a usage window (Claude, Codex, and any
 *   subscription whose windows a `reader` command can report).
 * - **seat**: a flat-rate subscription with nothing to budget (Copilot).
 * - **metered**: dollars per token, no window. Nothing paces against it and no
 *   start is admitted on it; a `reader` command may report the dollars left,
 *   which `positronic week` prints.
 */
export const POOL_BUDGET_SHAPES = ['window', 'seat', 'metered'] as const
export type PoolBudgetShape = (typeof POOL_BUDGET_SHAPES)[number]

/**
 * **A window read by a command rather than by a status line.**
 *
 * A pool whose pane paints no status line can still have a five-hour and a
 * weekly window. Shaped a `seat`, it is never over, so rows start against a
 * spent quota and crash with their work lost.
 *
 * So a window pool may name the command that reveals them. It runs with the
 * agent repo as its working directory — the repo that owns the credential and
 * the endpoint — and prints either `{version: 2, windows}`, any windows it has,
 * or version 1's `{fiveHourPct, weekPct, resetsAt}`, with `readAt` and `stale`
 * if it has them (`readPoolPrint` reads both; docs/pool-reader.md). An argv array
 * rather than a shell line, so nothing in it is quoted or expanded. The daemon
 * does not hold a pass for it, and kills it after two minutes.
 */
export const PoolReaderConfig = z.strictObject({
  command: z
    .array(NonEmpty)
    .min(1)
    .describe('argv run in the agent repo, printing {version: 2, windows} or {fiveHourPct, weekPct, resetsAt} as JSON'),
})
export type PoolReaderConfig = z.infer<typeof PoolReaderConfig>

/**
 * **How a window pool spends its week: a seventh a day, or freely to its
 * windows.**
 *
 * - **day-share** — held to the night's cumulative day share of its week, about
 *   14.3% a day, as well as to both windows. What every paced pool did before
 *   this field, and what an absent `pace` still means.
 * - **none** — held to its five-hour window and its weekly ceiling and nothing
 *   else. Its reading carries no `paceGap`, because there is no pace to stand
 *   from.
 *
 * His ruling, 3 October 2026, 8:26 AM: *"Codex can swap its pacing pattern"* —
 * Codex spends freely to its live five-hour window with the weekly ceiling as
 * the backstop, and Claude keeps the day share. The only way out before this
 * was the week override, which lifts Claude's too, so the agent repo pointed
 * the Codex pool at a reader that reported no week at all.
 *
 * Read by a pool that names a `reader` and by a Codex pool. A Claude pool's
 * week is the run's own cap (`claudePoolPercent`) and reads no `pace`; `doctor`
 * refuses `none` on one rather than let it sit there meaning nothing.
 */
export const POOL_PACES = ['day-share', 'none'] as const
export type PoolPace = (typeof POOL_PACES)[number]

/**
 * **A dollar meter.** An argv array run in the instance folder, printing
 * `{leftUsd}` (`poolCreditOf` reads that print). The balance is shown and
 * nothing is held against it.
 */
export const MeterReaderConfig = z.strictObject({
  command: z
    .array(NonEmpty)
    .min(1)
    .describe('argv run in the instance folder, printing {leftUsd} as JSON'),
})
export type MeterReaderConfig = z.infer<typeof MeterReaderConfig>

export const PoolBudgetConfig = z.discriminatedUnion('shape', [
  z.strictObject({
    shape: z.literal('window'),
    ceilingPct: z
      .number()
      .min(0)
      .max(100)
      .describe('stop starting work in this pool when its window is this far spent'),
    reader: PoolReaderConfig.optional().describe(
      "the command that reads this pool's windows; absent means the runner kind's own reader",
    ),
    pace: z
      .enum(POOL_PACES)
      .optional()
      .describe(
        'day-share holds the week to a seventh a day; none spends freely to both windows; absent is day-share',
      ),
  }),
  z.strictObject({
    shape: z.literal('seat'),
  }),
  z.strictObject({
    shape: z.literal('metered'),
    reader: MeterReaderConfig.optional().describe(
      'the command that reads the dollars left; positronic week prints them',
    ),
  }),
])
export type PoolBudgetConfig = z.infer<typeof PoolBudgetConfig>

/**
 * What `claude --permission-mode` accepts, read off `claude --help` from
 * Claude Code 2.1.288 on 2 October 2026.
 */
export const CLAUDE_PERMISSION_MODES = [
  'acceptEdits',
  'auto',
  'bypassPermissions',
  'manual',
  'dontAsk',
  'plan',
] as const

/**
 * **The modes a pool may start its panes in: every one but `bypassPermissions`.**
 * That mode skips every check, the deny rules a settings file writes included,
 * so no allowlist could bound what an unattended pane does.
 */
export const POOL_PERMISSION_MODES = [
  'acceptEdits',
  'auto',
  'manual',
  'dontAsk',
  'plan',
] as const satisfies readonly Exclude<
  (typeof CLAUDE_PERMISSION_MODES)[number],
  'bypassPermissions'
>[]
export type PoolPermissionMode = (typeof POOL_PERMISSION_MODES)[number]

/**
 * **How a pool's Claude panes start: a permission mode and a settings file.**
 *
 * An interactive pane left in the login's default mode can stop at the first
 * tool call that needs a permission decision, paint nothing more, and sit to
 * the backstop. A runner cannot change that mode: its `envFile` and `settings`
 * are shell files the pane sources, and `herdr agent start` takes no command
 * override.
 *
 * Both fields become arguments after Herdr's `--` — `--permission-mode` and
 * `--settings` — on every **Claude** pane whose pool is this one or below it
 * (`poolAgentFor`, nearest pool first per key). No other kind reads them, and a
 * `taskAgents` link of another kind into such a pool is refused at load.
 *
 * **This `settings` is not a runner's `settings`.** That one is a shell file
 * sourced in the pane; this one is a Claude Code settings JSON — the allowlist
 * `dontAsk` needs — handed to `claude --settings`. Absent fields send nothing,
 * so a pool with no `agent` starts its panes exactly as before.
 */
export const PoolAgentConfig = z.strictObject({
  permissionMode: z
    .enum(POOL_PERMISSION_MODES, {
      error: (issue) =>
        issue.input === 'bypassPermissions'
          ? 'bypassPermissions skips every permission check, deny rules included, ' +
            `so a pool may not start its panes in it; use one of ${POOL_PERMISSION_MODES.join(', ')}.`
          : `${JSON.stringify(issue.input)} is not a mode claude --permission-mode accepts ` +
            `here; use one of ${POOL_PERMISSION_MODES.join(', ')}.`,
    })
    .optional()
    .describe(
      "the mode a Claude pane starts in, as claude --permission-mode; absent is the login's default",
    ),
  settings: z
    .string()
    .startsWith('/', 'A settings file is an absolute path.')
    .optional()
    .describe('a Claude Code settings JSON passed as claude --settings; never sourced'),
})
export type PoolAgentConfig = z.infer<typeof PoolAgentConfig>

/** A named capacity bucket. Parent capacity is checked in addition to this cap. */
export const PoolConfig = z.strictObject({
  concurrency: z.number().int().nonnegative().describe('how many tasks this pool may run at once'),
  models: z.array(NonEmpty).min(1).optional().describe('exact model slugs this pool permits, required by agy routes'),
  parent: NonEmpty.optional().describe('the parent pool whose capacity is shared'),
  arm: NonEmpty.optional().describe('the independently metered arm this pool consumes'),
  budget: PoolBudgetConfig.optional().describe(
    'the budget shape this pool is paced against; absent means no per-pool budget',
  ),
  /**
   * **The pool is out of play: declared, and not to be used.**
   *
   * Zero concurrency pauses new starts. Benching also removes the pool
   * from routing and rejects rows pinned to it. Zero on a metered pool that
   * names a reader is a dollar meter, which counts as benched (`isMeterPool`).
   *
   * A benched pool, **and every pool below it**, is left out of every runner
   * chain (`pinnedChainFor`), is never offered as free (`underfilledPools`,
   * `aSeatStandsFree`), and a row that names it — through its own `agent.pool`
   * or its `pools` pin — is refused `pool-benched`. Absent means in play, so
   * every config written before this field reads exactly as it did.
   */
  benched: z
    .boolean()
    .optional()
    .describe('true takes this pool, and every pool below it, out of play'),
  /**
   * How this pool's Claude panes start — `PoolAgentConfig` says why. Absent
   * means as they always did; configs written before this field name none.
   */
  agent: PoolAgentConfig.optional().describe(
    "the permission mode and settings file this pool's Claude panes start with",
  ),
})
export type PoolConfig = z.infer<typeof PoolConfig>

/** Named inference capacities. The table is optional for backwards compatibility. */
export const PoolsConfig = z.record(NonEmpty, PoolConfig).superRefine((pools, ctx) => {
  for (const [name, pool] of Object.entries(pools)) {
    if (pool.parent !== undefined && pools[pool.parent] === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: [name, 'parent'],
        message: `pool ${JSON.stringify(pool.parent)} does not exist`,
      })
    }
  }

  for (const name of Object.keys(pools)) {
    const seen = new Set<string>()
    let current: string | undefined = name
    while (current !== undefined) {
      if (seen.has(current)) {
        ctx.addIssue({
          code: 'custom',
          path: [name, 'parent'],
          message: 'pool parents may not form a cycle',
        })
        break
      }
      seen.add(current)
      current = pools[current]?.parent
    }
  }
})
export type PoolsConfig = z.infer<typeof PoolsConfig>

/**
 * **One agent size: a model, an effort, or both.** Strict, so a misspelled key
 * is refused at load rather than dropped — a silently stripped field is the
 * failure `QueueEntryS` has already cost a night on. The same shape is a queue
 * row's `agent` override. `pool` selects the capacity bucket; `waitMinutes`
 * controls how long a saturated chain link is held before the next link.
 */
export const TaskAgentConfig = z
  .strictObject({
    kind: z
      .enum(TASK_AGENT_KINDS)
      .optional()
      .describe('the runner; absent keeps the configured Claude runner'),
    model: NonEmpty.optional().describe('the model a task agent starts on'),
    effort: ReasoningEffortSchema.optional().describe('the reasoning effort it starts at'),
    pool: NonEmpty.optional().describe('the capacity pool this runner consumes'),
    arm: NonEmpty.optional().describe('the independently metered arm this runner consumes'),
    role: NonEmpty.optional().describe('the capability role to discover on the selected arm'),
    throttle: ArmThrottle.optional().describe('a lower-only lane throttle override'),
    waitMinutes: z
      .number()
      .nonnegative()
      .optional()
      .describe('how long a full pool holds this chain link before falling'),
    /**
     * **A file the pane sources before the agent starts**, for a runner that
     * needs environment rather than arguments.
     *
     * `model` and `effort` are arguments and stay arguments. This is the third
     * thing: an endpoint reached by `ANTHROPIC_BASE_URL` and a token, which
     * `agent start` has no flag for — it runs the canonical executable and takes
     * no command override, so the variables have to be in the pane's shell
     * before the agent is started in it.
     *
     * Absolute, because the pane's working directory is the repo the row writes
     * to and a relative path would resolve somewhere different for every row.
     * **The path is what travels, never the contents** — the file reads a secret
     * off disk, and typing exports into the pane would put a key in its
     * scrollback and its shell history.
     */
    envFile: z
      .string()
      .startsWith('/', 'An env file is an absolute path.')
      .optional()
      .describe('a file the pane sources before the agent starts'),
    /**
     * **A settings file the pane sources before the agent starts**, for an
     * agent that needs its own Claude Code configuration — the statusline
     * color that says which account a pane is spending.
     *
     * Same shape as `envFile`: absolute, optional, sent as a path, refused
     * when unreadable.
     */
    settings: z
      .string()
      .startsWith('/', 'A settings file is an absolute path.')
      .optional()
      .describe('a settings file the pane sources before the agent starts'),
    /**
     * Variables the pane starts with; `RunnerEnv` says why, and the login it
     * exists to name. Absent on a link of the assistant's own kind means
     * `agent.env`; on any other kind, the session's inherited environment.
     */
    env: RunnerEnv.optional().describe(
      "variables the pane starts with; absent on the assistant's own kind means agent.env",
    ),
  })
  .superRefine((entry, ctx) => {
    if (entry.model !== undefined && entry.role !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['role'],
        message: 'a runner names either a concrete model or a discoverable role, not both',
      })
    }
  })
export type TaskAgentConfig = z.infer<typeof TaskAgentConfig>

/**
 * **One runner or a chain of them, first choice first.**
 *
 * His ask, 16 September: *"classes should have more than one option for model
 * to run on. the field being an array rather than a string fixes this, in
 * priority order."* A single object is today's shape, unchanged. An array is
 * the chain: the daemon tries the first, and on a known fault falls to the
 * next. `taskAgents.default` is the last resort after the array.
 */
export const RunnerEntry = z.union([TaskAgentConfig, z.array(TaskAgentConfig).min(1)])
export type RunnerEntry = z.infer<typeof RunnerEntry>

/**
 * **Which agent a task gets, by its row's class.** Resolution is `agentFor`'s.
 * A class no row uses is fine, and a class the table does not name takes
 * `default`.
 */
export const TaskAgentsConfig = z.strictObject({
  default: TaskAgentConfig.default({}).describe('what a class the table does not name gets'),
  byClass: z
    .record(NonEmpty, RunnerEntry)
    .default({})
    .describe("one entry per queue-row class, keyed by the row's class"),
  /**
   * **Models the person never uses, so nothing may start on them.** 3 October:
   * two rows spent the Codex five-hour window by 12:55 AM; 1 October: eight
   * visual rows ran on Sonnet. A name matches as the routing table's forbidden
   * families do (`whyModelBlocked`): the whole lower-cased model, or one of its
   * hyphenated parts, so `sonnet` blocks `claude-sonnet-4-5` and `sonnet`
   * alike. A row that names a blocked model is refused `model-blocked`; a
   * class, default or routed link on one is cut, and the row is refused only
   * when no link is left. Absent blocks nothing.
   */
  blocked: z
    .array(NonEmpty)
    .optional()
    .describe('models nothing may start on, whichever row, class, default or route names them'),
})
export type TaskAgentsConfig = z.infer<typeof TaskAgentsConfig>

/** Validate Claude efforts after resolving the runner a class inherits. */
export function invalidClaudeTaskEffort(table: TaskAgentsConfig | undefined, fallbackKind: string): string | null {
  if (table === undefined) return null
  const defaultKind = table.default.kind ?? fallbackKind
  const invalid = (entry: TaskAgentConfig): boolean => {
    const effort = entry.effort ?? table.default.effort
    return (entry.kind ?? defaultKind) === 'claude' && effort !== undefined && !isClaudeEffort(effort)
  }
  if (invalid(table.default)) return 'taskAgents.default'
  const entry = Object.entries(table.byClass).find(([, runners]) =>
    (Array.isArray(runners) ? runners : [runners]).some(invalid))
  return entry === undefined ? null : `taskAgents.byClass.${entry[0]}`
}

/**
 * Ordered model tiers used only to choose an independent reviewer for code.
 *
 * The order is configuration because this package cannot measure model quality.
 * `suggestion` records whose provisional ordering this is, rather than dressing
 * a policy choice up as a benchmark result.
 */
export const ReviewTiersConfig = z.strictObject({
  models: z.array(NonEmpty).min(2).describe('models from lower to higher review tier'),
  suggestion: NonEmpty.describe('why this provisional order exists; it is not a measurement'),
}).refine((tiers) => new Set(tiers.models).size === tiers.models.length, {
  message: 'review tier models must be unique, because a repeated model has no single rank',
  path: ['models'],
})
export type ReviewTiersConfig = z.infer<typeof ReviewTiersConfig>

/* ------------------------------------------------------------- schema -- */

export const CONFIG_VERSION = 1

/**
 * **Whether the engine merges a green row, keyed by the target repository's
 * GitHub `owner/name`.** `on-green` merges once the row's checks pass;
 * `after-review` waits for review. One instance can run repositories under
 * different policies, so the block is a map and not one scalar.
 */
export const MergeConfig = z.record(
  z.string().regex(/^[\w.-]+\/[\w.-]+$/, 'A merge key is a GitHub owner/name.'),
  z.enum(['on-green', 'after-review']),
)

/**
 * **How live supervision may move a stalled row up its routed chain.**
 * `fable.enabled` is the one switch that lets a step-up reach Fable, and it
 * fails closed: Fable "never runs by accident" (proposal 014, §6), so an absent
 * block, an absent key and `false` all keep it off.
 */
export const SupervisionConfig = z.strictObject({
  fable: z.strictObject({
    enabled: z.boolean().default(false).describe('allow a step-up to choose Fable; off unless set'),
  }).default({ enabled: false }),
})
export type SupervisionConfig = z.infer<typeof SupervisionConfig>

export const ConfigV1 = z.object({
  version: z.literal(1),

  agent: z.object({
    /** The standing session for context-heavy prompts. The core never holds the name. */
    name: z.string().refine(isInstanceName, 'Invalid instance name').describe('the named session the daemon wakes'),
    repo: z
      .string()
      .startsWith('/', 'The agent repo is an absolute path.')
      .describe('absolute path to the agent repo, which holds this file'),
    /**
     * Which coding agent the assistant's pane runs, as `herdr agent start --kind`
     * names it. `init --agent-kind` writes it and `doctor` prints it back; only
     * the lines telling a person what to type read it, so a config that never
     * named one is a valid one and reads as `claude`. Lines written before this
     * carry none, and nothing folds it.
     */
    kind: NonEmpty.optional().describe(
      'the herdr agent kind the assistant pane runs; claude when absent',
    ),
    /**
     * **The login the assistant itself runs on**, as the variables its runner
     * reads — `CLAUDE_CONFIG_DIR` for a Claude assistant on its own account.
     * Every helper and task link of `kind`'s kind starts with it unless its own
     * runner entry names `env`, so the default integration is the assistant's
     * kind *and* its login, never whichever login the herdr server inherited.
     * Absent means the pane's inherited environment, as every config written
     * before this field had. Lines written before it carry none.
     */
    env: RunnerEnv.optional().describe(
      "the assistant's own login, as its runner's environment; helpers and tasks on its kind inherit it",
    ),
    /**
     * **The model and effort the daemon starts the assistant's pane on, when no
     * pane answers to `name`.** A run that finds the standing session gone
     * starts it (`standingStartFor`), and these are the two arguments a person
     * would otherwise type by hand. Absent means the runner's own default.
     * Lines written before these carry none, and nothing folds them.
     */
    model: NonEmpty.optional().describe(
      "the model the daemon starts the assistant's pane on when none answers; the runner's default when absent",
    ),
    effort: ReasoningEffortSchema
      .optional()
      .describe(
        "the effort the daemon starts the assistant's pane on when none answers; the runner's default when absent",
      ),
    /** Which lifecycle states may be woken, §13.1's table as data. */
    wakeable: z.array(z.enum(AGENT_LIFECYCLES)).default(['idle', 'working', 'done']),
  }),

  zone: NonEmpty.describe('the IANA zone a deadline like 08:00 is read in'),

  /**
   * **A lane's name has to be usable as a name, and that is all this can check.**
   *
   * This refused any lane `wakeFor` did not know, which was two: the type said
   * *any lane* and the validator said *midnight or noon*, and nothing between
   * them said why. `wakeFor` is total now — an unknown lane gets `lane-wake` —
   * so the old refusal is gone and the question becomes what is left to refuse.
   *
   * **What is left is what a lane's name is used as.** It is a directory under
   * `queue/`, a segment of the run id and so of `runs/<id>/`, and half of
   * the launchd label `labelFor` builds. A name with a slash, a dot or a space
   * in it makes a queue path that is not where the reader looks, a label that
   * `tame` mangles into something else, and — for `.` and `..` — a path that
   * climbs out of the repo. None of that fails loudly; it fails as an empty
   * queue at 3am, which is the outcome the refusal this replaces existed to
   * prevent.
   *
   * **The two facts that actually decide whether a lane can run are not here.**
   * A lane needs a queue directory and a launchd job, and this schema sees
   * neither: it is pure, it takes no root, and it runs on a machine `init` may
   * never have touched. `doctor` sees both and now reports both — the missing
   * job it already did, the missing queue directory as of this change — and
   * `doctor` is what the agent repo's `validate.py` runs at every wake. So the
   * refusal did not go away; it moved to the layer that can tell the truth.
   *
   * **An empty map is an install, not a mistake.** An assistant that works only
   * by day, in a pane a person opened, has no lane: `init` writes no launchd job
   * for it, `doctor` requires no skill for a prompt only a lane's run can send,
   * and the daemon refuses to start with the reason. `loadConfig` reads a missing
   * key the same way (`absentLanesAreNone`).
   */
  lanes: z
    .record(NonEmpty, LaneConfig)
    .describe('one entry per lane, keyed by its name')
    .superRefine((lanes, ctx) => {
      for (const lane of Object.keys(lanes)) {
        if (LANE_NAME.test(lane)) continue
        ctx.addIssue({
          code: 'custom',
          path: [lane],
          message:
            `lane ${JSON.stringify(lane)} is not a usable lane name: a lane names a ` +
            'directory under queue/, a run id and a launchd label, so it may hold only ' +
            'letters, digits, hyphens and underscores',
        })
      }
    }),

  /**
   * M6 §2 — **the launchd labels this install retires.**
   *
   * `init` loads the job it writes now, and a machine that has been through
   * more than one install has more than one job that could start a daemon over
   * this repo. A retired label that is still loaded is the failure that reads
   * as healthy: two supervisors, one log, and neither of them wrong about
   * anything it can see. So the install writes down what it replaced, and
   * `doctor` fails on any of them still loaded.
   *
   * Additive, with a default, so a config written before this still loads and
   * still means what it meant. The version stays 1 (M5.5 decision 1).
   */
  supersedes: z
    .array(NonEmpty)
    .default([])
    .describe('launchd labels this install replaces and no longer wants loaded'),

  budget: z.object({
    windowCeilingPct: z
      .number()
      .min(0)
      .max(100)
      .describe('stop starting work when the window is this far spent'),
    dollarsPerAgentMinute: z
      .number()
      .positive()
      .describe('the seed rate §5.8 calibration replaces as samples arrive'),
    /**
     * **The conversion the room model was missing.**
     *
     * `dollarsPerAgentMinute` is dollars per agent-minute; `CostPerPoint` is
     * dollars per window point. They are different units and `seedFrom` passed
     * one as the other, which is why every `headroom.dollars` of 29 August was
     * an exact multiple of 0.35 and why a whole five-hour window was implicitly
     * priced at $35.
     *
     * Both terms are config so the arithmetic is visible rather than a literal
     * inside a conversion. **The default is an estimate and the only one in
     * this field**: `planning-the-night` says one agent burns roughly 0.3% of
     * the five-hour window a minute, so a point costs about 3.33 agent-minutes.
     * Calibration replaces the whole rate once its pairs span
     * `POINTS_A_FIT_NEEDS` points of window, so this seeds the first of a run
     * and then stops mattering.
     *
     * **What it asserts, and what the runs of 2–11 September measured.** At
     * 3.33, one agent spends 90% of a window in five hours: the seed prices a
     * window as one agent's five hours, $117 at the default rate. The runs
     * measured more room than that, and how much more depends on who else is
     * spending the window. Agent-minutes per point came out at 2.4 to 3.3 on the
     * day lanes, while he is working in the same window, and 4.3 to 12.3 on the
     * nights, median 5.6. So there is no one figure to replace this with: a
     * default right for the night is twice too generous for the day. It stays
     * an estimate that errs toward refusing, for the ten points it governs, and
     * the measured rate is the one a run spends against after them.
     */
    agentMinutesPerWindowPoint: z
      .number()
      .positive()
      .default(3.33)
      .describe('how many agent-minutes burn one point of the five-hour window'),
    /**
     * **§5.1's other window, which nothing read until now.**
     *
     * `windowCeilingPct` governs the five-hour window and was the only ceiling
     * that existed. The seven-day limit is not a string of five-hour windows —
     * maxing them overnight plus noon runs plus his own work exceeds the weekly
     * cap, which is what happened in the week to 30 August.
     *
     * Every term is here rather than in the code because every term is a
     * decision: the cadence is decision 59, the reserve is his own estimate of
     * his own usage, and the hours of his day are his to name. Defaulted
     * throughout, so a config written before this still loads and still means
     * what it meant.
     */
    week: z
      .object({
        resetZone: z.string().optional().describe('time zone for the weekly reset; absent preserves the run zone'),
        resets: z
          .object({
            day: z.enum(WEEKDAYS).default('tuesday'),
            at: z
              .string()
              .regex(/^\d{1,2}:\d{2}$/, 'A reset time is HH:MM.')
              .default('09:00'),
          })
          .default(() => ({ day: 'tuesday' as const, at: '09:00' })),
        /**
         * His own hand work, per day, and **not** his job — that is on an
         * enterprise plan and never touches this quota.
         *
         * It is held only while his day is still running. Past 22:00 the day it
         * belonged to is over, he either spent it or declined to, and the
         * midnight run is the only thing left that can use it.
         */
        humanReservePct: z
          .number()
          .min(0)
          .max(100)
          .default(3)
          .describe('the share of each day that is his own hand work, ahead of the night'),
        /**
         * **What the noon lane may take of a day, measured rather than chosen.**
         *
         * Over 25–30 August, midnight ran 6 times for $691.12 and noon 5 times
         * for $204.81 — noon is 23% of the two lanes' spend, and 23% of the
         * 11.29 left after his reserve is 2.60.
         *
         * It is capped because it runs *before* the night and would otherwise
         * leave it nothing. On 29 August noon cost $80.64, half a median night,
         * out of a lane whose queue is only what the night proposed.
         */
        noonDailyPct: z
          .number()
          .min(0)
          .max(100)
          .default(2.6)
          .describe('the share of each day a lane running ahead of the night may take'),
        /**
         * **When his day runs.** He named 08:00 and *"around 10 PM"* and
         * invited the question — *"depending on the human, who you might ask"* —
         * so both are config. Only `to` can really bite: set too early it
         * releases his reserve while he is still working.
         */
        /**
         * **When his day runs.** Out of the cap arithmetic entirely — it is
         * here to settle which consumer a lane is, by the hours it keeps. A
         * lane waking inside these hours runs ahead of the night.
         */
        humanDay: z
          .object({
            from: z
              .string()
              .regex(/^\d{1,2}:\d{2}$/, 'An hour of the day is HH:MM.')
              .default('08:00'),
            to: z
              .string()
              .regex(/^\d{1,2}:\d{2}$/, 'An hour of the day is HH:MM.')
              .default('22:00'),
          })
          .default(() => ({ from: '08:00', to: '22:00' })),
        /**
         * **The last night may spend the whole window.** *"the day 7 night lane
         * should be able to utilize 100% of the 7 day."* `windowCeilingPct`
         * holds room back for the rest of a window, and on the last night there
         * is no rest of it. Turning this off is the only way that ceiling
         * touches the weekly path at all.
         */
        finalNightTakesAll: z
          .boolean()
          .default(true)
          .describe('let the last night of the window spend all of what is left'),
      })
      .default(() => ({
        resetZone: 'UTC',
        resets: { day: 'tuesday' as const, at: '09:00' },
        humanReservePct: 3,
        noonDailyPct: 2.6,
        humanDay: { from: '08:00', to: '22:00' },
        finalNightTakesAll: true,
      })),
  }),

  /**
   * **Where the instruments this installation runs are, when it runs them.**
   *
   * A reading comes from the instrument with the most information. The
   * richest one Claude Code offers is the payload it hands its own status line
   * on every message — both windows, both resets, as
   * epochs — and an installation can have its status line write that payload
   * down, one file per pane, before it renders it. An installation that does
   * not is not broken; it gets the status bar scrape, which is what a fallback
   * is for. So the whole block is optional and so is the value in it.
   */
  harness: z
    .object({
      /**
       * The directory the status line drops its payload into, one
       * `<pane>.json` per pane. Empty means `$HOME/.claude/statusline`, the
       * same *empty means the usual place* `tuning.transcriptRoot` uses — the
       * core ships no path and the boot path resolves it.
       */
      statusDrop: z
        .string()
        .default('')
        .describe(
          "where the status line drops its payload; empty means agent.env's CLAUDE_STATUSLINE_DIR, then $HOME/.claude/statusline",
        ),
    })
    .default(() => ({ statusDrop: '' })),

  /**
   * **What the claim does to herdr before a run dispatches anything.**
   *
   * Every run in every lane closes each herdr workspace older than this many
   * hours, except the assistant's, one with an agent working or blocked, and
   * one a live task owns — `packages/deciding/src/sweep.ts` holds the rule and the
   * night that made it one. There is no off: a config that leaves this out
   * means 48, and the value must be positive.
   */
  herdr: z
    .object({
      /**
       * **The one herdr socket this assistant's calls go to.** `init` records
       * it from `HERDR_SOCKET_PATH` in the pane it runs in, or from
       * `--herdr-session` resolved through `herdr session list`. Every call
       * the CLI and the daemon make for this assistant dials it, so every
       * pane it spawns opens in its own session, and a socket that does not
       * answer is `harness-unreachable` — **never a fall back to the default
       * session.** On 29 September an assistant installed for a session named
       * for a day job opened its panes in `default`, because nothing recorded the
       * session and launchd's environment names none.
       *
       * **Absent is refused, not defaulted.** A config written before this
       * field carries none, and it used to dial the environment's socket, then
       * herdr's default (`defaultSocketPath`) — the fall back that put one
       * assistant's panes in another's session. Now `init` will not write a
       * config without one, the daemon will not boot one, the CLI's herdr
       * calls answer unreachable, and `doctor` marks it BAD with the fix.
       */
      socket: z
        .string()
        .startsWith('/', 'The herdr socket is an absolute path.')
        .optional()
        .describe(
          "this assistant's herdr session socket; required by init, the daemon and doctor",
        ),
      closeWorkspacesOlderThanHours: z
        .number()
        .positive()
        .default(CLOSE_WORKSPACES_OLDER_THAN_HOURS)
        .describe(
          'close any herdr workspace older than this at the start of every run, in hours',
        ),
    })
    .default(() => ({ closeWorkspacesOlderThanHours: CLOSE_WORKSPACES_OLDER_THAN_HOURS })),

  /**
   * `parse({})` rather than a literal: every field already carries its own
   * default, and writing them twice is how the two copies drift.
   */
  helper: HelperConfig.default(() => HelperConfig.parse({})),
  tuning: TuningConfig.default(() => TuningConfig.parse({})),

  /**
   * The model and effort a task agent starts on, by its row's class. Absent
   * means every task starts on the CLI's own default, which is what every
   * config written before this field said by saying nothing.
   */
  taskAgents: TaskAgentsConfig.optional(),

  /** The unmeasured ordering used to require an independent, higher-tier reviewer. */
  reviewTiers: ReviewTiersConfig.optional(),

  /** Named inference capacity pools; absent preserves lane-only admission. */
  pools: PoolsConfig.optional(),

  /** Independently billed or rate-limited accounts used by one or more pools. */
  arms: ArmsConfig.optional(),

  /**
   * §7 row 13's other half. Absent means the agent repo has one writer and
   * needs no handshake; present means the daemon takes that repo's own lock
   * before it commits or pushes. On the installation this was built against
   * that is `var/.repo.lock`; the name is the agent's to choose.
   */
  workspaceLock: WorkspaceLockConfig.optional(),

  /**
   * This assistant's own recall index. Absent means the machine's default memex
   * root, which is what a config written before the block meant; present means
   * `doctor`, `recall` and the index job all name its root.
   */
  recall: RecallConfig.optional(),

  sources: z.array(SourceConfig).default([]),
  recovery: z.partialRecord(z.enum(FAULT_KINDS), RecoveryConfig).default({}),
  prompts: PromptConfig.default({ preamble: '', skills: {} }),
  ui: UiTheme.optional(),

  /**
   * The merge policy, per target repository. Absent, or a repository
   * the block does not name, means the engine never merges there.
   */
  merge: MergeConfig.optional(),

  /** Live supervision's step-up gate. Absent means Fable stays off. */
  supervision: SupervisionConfig.default({ fable: { enabled: false } }),
})

export type ConfigV1 = z.infer<typeof ConfigV1>

/* --------------------------------------------------------- migrations -- */

export type Migration = {
  readonly from: number
  readonly to: number
  readonly describe: string
  readonly up: (c: Record<string, unknown>) => Record<string, unknown>
}

/**
 * **v0 is a config written before there was a version field**, which is the
 * only v0 that ever existed. §12.6 gives a `1 → 2` migration as its worked
 * example and no v2 exists yet; `M2-09` requires a v0 fixture that migrates
 * forward, so this is the chain that is real.
 *
 * This is the part most likely to be skipped and most expensive to add later.
 */
export const MIGRATIONS: readonly Migration[] = [
  {
    from: 0,
    to: 1,
    describe: 'stamp the version a config written before versioning did not carry',
    up: (c) => ({ ...c, version: 1 }),
  },
]

const migrateLegacyBudgetArm = (c: Record<string, unknown>): Record<string, unknown> => {
  if (c['arms'] !== undefined) return c
  const budget = c['budget']
  if (typeof budget !== 'object' || budget === null || Array.isArray(budget)) return c
  const ceiling = (budget as Record<string, unknown>)['windowCeilingPct']
  if (typeof ceiling !== 'number') return c
  const pools = c['pools']
  // A lane-only legacy config keeps the old global path byte-for-byte. The
  // synthetic arm is needed when named pools exist and otherwise-unbound pools
  // need an explicit compatibility meter.
  if (typeof pools !== 'object' || pools === null || Array.isArray(pools)) return c
  const nextPools = Object.fromEntries(
    Object.entries(pools).map(([name, value]) => {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return [name, value]
      }
      const pool = value as Record<string, unknown>
      return [name, pool['arm'] === undefined ? { ...pool, arm: 'legacy' } : pool]
    }),
  )
  return {
    ...c,
    arms: {
      legacy: {
        adapter: 'legacy-window',
        meter: { kind: 'status-command', command: 'legacy-window-reading' },
        quota: { unit: 'percent', amount: 100 },
        window: { kind: 'calendar-week', weekday: 'tuesday', at: '09:00', zone: c['zone'] },
        throttle: { spendPct: ceiling },
      },
    },
    pools: nextPools,
  }
}

/**
 * **No `lanes` key reads as no lanes.** An assistant that works only by day
 * has nothing for a lane to do, and a hand-written config for one has no
 * reason to spell out an empty map. Read here rather than as a schema
 * default, because a default would take `lanes` out of `questionsFor` and
 * `init` would stop asking about them for every install, not just this one.
 *
 * Only an absent key is filled. A `lanes` that is present and wrong is still
 * the schema's to refuse, in the schema's words.
 */
const absentLanesAreNone = (c: Record<string, unknown>): Record<string, unknown> =>
  c['lanes'] === undefined ? { ...c, lanes: {} } : c

const versionOf = (raw: Record<string, unknown>): number => {
  const v = raw['version']
  return typeof v === 'number' ? v : 0
}

export type ConfigLoad =
  | {
      readonly kind: 'loaded'
      readonly config: ConfigV1
      readonly migrated: readonly string[]
      /** What loaded but is probably not what was meant. Empty when nothing is. */
      readonly warnings: readonly string[]
    }
  | { readonly kind: 'refused'; readonly why: string }

/**
 * **The one pool name that spends the Claude window.** `decide` sizes a row
 * against the five-hour headroom, reserves Claude room for it, refuses it
 * `week-cap-reached` and holds it under a full window only when its pool is
 * this one or sits under it. The match is by name and nothing else.
 */
export const CLAUDE_POOL = 'claude'

/**
 * **What a config may hold and load cleanly, and is still probably wrong.**
 * Warned rather than refused, because each is a real shape somebody could mean.
 *
 * - A pools table with no pool named `CLAUDE_POOL`. A link that names no pool
 *   is still in the `claude` pool and metered as before, but a Claude pool
 *   under any other name spends the Claude window unmetered. The 26 September
 *   stack review found the coupling; this names it rather than changing it.
 */
export function configWarnings(config: ConfigV1): readonly string[] {
  const pools = config.pools
  if (pools === undefined || Object.values(pools).every(isMeterPool)) return []
  if (pools[CLAUDE_POOL] !== undefined) return []
  return [
    `pools names no pool ${JSON.stringify(CLAUDE_POOL)}, and only that pool and the ` +
      'pools under it are sized and held against the Claude window. A Claude link that ' +
      'names another pool spends that window unmetered.',
  ]
}

/**
 * **The kind a task runs on when nothing narrower names one**: `tuning.taskKind`,
 * then the assistant's own `agent.kind`, then `claude`. The one reader, so no
 * caller can put `'claude'` back as a default of its own.
 */
export const taskKindOf = (config: {
  readonly agent: { readonly kind?: string | undefined }
  readonly tuning: { readonly taskKind?: string | undefined }
}): string => config.tuning.taskKind ?? config.agent.kind ?? DEFAULT_RUNNER_KIND

/**
 * **Every runner kind this install can start**: the assistant's own, the task
 * kind, the helper's runner and every `taskAgents` link. What a folder that
 * only one runner reads — Cursor's `~/.cursor/skills` — is written for.
 */
export const runnerKindsOf = (config: {
  readonly agent: { readonly kind?: string | undefined }
  readonly tuning: { readonly taskKind?: string | undefined }
  readonly helper?: { readonly runner?: { readonly kind?: string | undefined } | undefined }
  readonly taskAgents?: TaskAgentsConfig | undefined
}): ReadonlySet<string> => {
  const kinds = new Set<string>([config.agent.kind ?? DEFAULT_RUNNER_KIND, taskKindOf(config)])
  const helper = config.helper?.runner?.kind
  if (helper !== undefined) kinds.add(helper)
  const table = config.taskAgents
  if (table !== undefined) {
    for (const entry of [table.default, ...Object.values(table.byClass).flat()]) {
      if (entry.kind !== undefined) kinds.add(entry.kind)
    }
  }
  return kinds
}

/**
 * A helper runner's model, checked against the kind it will actually start —
 * which is `agent.kind` when the runner names none, and only this function can
 * see both.
 */
const validateHelperRunner = (config: ConfigV1): string | null => {
  const runner = config.helper.runner
  if (runner?.model === undefined) return null
  const kind = runner.kind ?? config.agent.kind ?? DEFAULT_RUNNER_KIND
  const why = whyModelCannotRun({
    kind: kind as TaskAgentKind,
    model: runner.model,
    envFile: runner.envFile,
  }, config.pools)
  return why === null ? null : `helper.runner.model: ${why}`
}

const validateArmReferences = (config: ConfigV1): string | null => {
  const arms = config.arms ?? {}
  const known = new Set(Object.keys(arms))
  const check = (entry: TaskAgentConfig, where: string): string | null => {
    if (entry.arm !== undefined && !known.has(entry.arm)) {
      return `${where}.arm names unknown arm ${JSON.stringify(entry.arm)}`
    }
    /**
     * A role is resolved against an arm's capabilities, so a role with no arm
     * has nothing to resolve against, and a role a static arm does not declare
     * never will. Both would load and then skip the link at every start.
     */
    if (entry.role !== undefined && entry.arm === undefined) {
      return `${where}.role needs an arm to discover ${JSON.stringify(entry.role)} on`
    }
    const discovered = entry.arm === undefined ? undefined : arms[entry.arm]
    if (entry.role !== undefined && discovered !== undefined && isStaticArm(discovered)) {
      const declared = (discovered.capabilities ?? []).some(
        (capability) =>
          capability.blocked !== true && capability.roles.includes(entry.role ?? ''),
      )
      if (!declared) {
        return `${where}.role ${JSON.stringify(entry.role)} is not declared by arm ${JSON.stringify(entry.arm)}`
      }
    }
    if (entry.arm !== undefined && entry.throttle !== undefined) {
      const base = arms[entry.arm]
      if (base !== undefined && entry.throttle.spendPct > base.throttle.spendPct) {
        return `${where}.throttle.spendPct may not raise the arm throttle`
      }
    }
    return null
  }
  if (config.pools !== undefined) {
    for (const [name, pool] of Object.entries(config.pools)) {
      if (pool.arm !== undefined && !known.has(pool.arm)) {
        return `pools.${name}.arm names unknown arm ${JSON.stringify(pool.arm)}`
      }
    }
  }
  for (const [lane, settings] of Object.entries(config.lanes)) {
    for (const name of Object.keys(settings.pools ?? {})) {
      if (config.pools?.[name] === undefined) {
        return `lanes.${lane}.pools names unknown pool ${JSON.stringify(name)}`
      }
    }
  }
  const table = config.taskAgents
  if (table !== undefined) {
    const entries = [
      ['taskAgents.default', table.default],
      ...Object.entries(table.byClass).flatMap(([name, value]) =>
        (Array.isArray(value) ? value : [value]).map(
          (entry, index) => [`taskAgents.byClass.${name}[${index}]`, entry] as const,
        ),
      ),
    ] as const
    for (const [where, entry] of entries) {
      const error = check(entry, where)
      if (error !== null) return error
    }
  }
  return null
}

/**
 * **A pool's `agent` is Claude's flags, so a link of another kind into it is
 * refused.** `argsFor` sends them only to a Claude pane; a Codex link into a
 * `dontAsk` pool would load, start without the mode it was configured for,
 * and say nothing — the silently dropped field this config is strict to
 * prevent. A queue row's own `agent` is not seen here; only the table is.
 */
const validatePoolAgents = (config: ConfigV1): string | null => {
  const table = config.taskAgents
  if (table === undefined || config.pools === undefined) return null
  const fallbackKind = taskKindOf(config)
  const entries = [
    ['taskAgents.default', table.default] as const,
    ...Object.entries(table.byClass).flatMap(([name, value]) =>
      (Array.isArray(value) ? value : [value]).map(
        (entry, index) => [`taskAgents.byClass.${name}[${index}]`, entry] as const,
      ),
    ),
  ]
  for (const [where, entry] of entries) {
    const kind = entry.kind ?? fallbackKind
    if (kind === 'agy') {
      const pool = entry.pool ?? kind
      const why = whyModelCannotRun({ ...entry, kind, pool }, config.pools)
      if (why !== null) return `${where}: ${why}`
    }
    if (kind === 'claude') continue
    const pool = entry.pool ?? kind
    if (Object.keys(poolAgentFor(pool, config.pools)).length === 0) continue
    return (
      `${where} starts ${kind} in pool ${JSON.stringify(pool)}, whose agent sets Claude ` +
      'permission flags no other kind reads'
    )
  }
  return null
}

/**
 * Read, detect version, run each migration forward, validate. **An unknown
 * future version is a refusal with a clear message, never a best-effort parse**
 * — a core that half-understands a newer config is worse than one that stops.
 *
 * `migrated` names every step taken, so the shell knows whether to write the
 * upgraded file back.
 */
export function loadConfig(raw: unknown): ConfigLoad {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { kind: 'refused', why: ConfigRefused.notAnObject().message }
  }

  /** `raw` is narrowed to a non-null, non-array object; the index signature is what is missing. */
  let current = { ...raw } as Record<string, unknown>
  const agent = current['agent']
  if (typeof agent === 'object' && agent !== null && !Array.isArray(agent)) {
    if ('paneName' in agent || 'pane' in agent) {
      return { kind: 'refused', why: 'agent pane name is derived from agent.name; remove the pane field and set name' }
    }
  }
  const found = versionOf(current)

  if (found > CONFIG_VERSION) {
    return { kind: 'refused', why: ConfigRefused.fromTheFuture(found, CONFIG_VERSION).message }
  }

  const steps: string[] = []
  for (const m of MIGRATIONS) {
    if (versionOf(current) !== m.from) continue
    current = m.up(current)
    steps.push(`${m.from} → ${m.to}: ${m.describe}`)
  }

  if (versionOf(current) !== CONFIG_VERSION) {
    return {
      kind: 'refused',
      why: ConfigRefused.noPathForward(found, CONFIG_VERSION).message,
    }
  }

  current = absentLanesAreNone(migrateLegacyBudgetArm(current))

  const parsed = ConfigV1.safeParse(current)
  if (!parsed.success) {
    return {
      kind: 'refused',
      why: ConfigRefused.invalid(z.prettifyError(parsed.error)).message,
    }
  }

  const armError = validateArmReferences(parsed.data)
  if (armError !== null) return { kind: 'refused', why: armError }

  const agentConfig = parsed.data.agent
  if ((agentConfig.kind ?? DEFAULT_RUNNER_KIND) === 'claude' && agentConfig.effort !== undefined && !isClaudeEffort(agentConfig.effort)) {
    return { kind: 'refused', why: 'agent.effort is not a Claude reasoning effort' }
  }
  const invalidEffort = invalidClaudeTaskEffort(parsed.data.taskAgents, taskKindOf(parsed.data))
  if (invalidEffort !== null) return { kind: 'refused', why: `${invalidEffort}.effort is not a Claude reasoning effort` }

  const poolAgentError = validatePoolAgents(parsed.data)
  if (poolAgentError !== null) return { kind: 'refused', why: poolAgentError }

  const helperError = validateHelperRunner(parsed.data)
  if (helperError !== null) return { kind: 'refused', why: helperError }

  return {
    kind: 'loaded',
    config: parsed.data,
    migrated: steps,
    warnings: configWarnings(parsed.data),
  }
}

/**
 * The pools as one lane sees them: each pool the lane names takes the lane's
 * cap in place of the global one, and the rest keep theirs. Admission reads
 * `state.pools` alone, so folding the lane's caps in here is what makes the
 * lane's cap the first one read, and a parent's lane cap bind its children.
 * A pool the lane does not name, or a name `pools` does not declare, is left
 * as it was, and so is a meter pool: no cap gives it a slot.
 */
export function lanePools(
  pools: PoolsConfig,
  lane: { readonly pools?: Readonly<Record<string, number>> | undefined },
): PoolsConfig {
  const caps = lane.pools
  if (caps === undefined) return pools
  return Object.fromEntries(
    Object.entries(pools).map(([name, pool]) => {
      const cap = caps[name]
      return [name, cap === undefined || isMeterPool(pool) ? pool : { ...pool, concurrency: cap }]
    }),
  )
}
