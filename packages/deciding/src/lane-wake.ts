/**
 * **Which wake a lane's run sends.**
 *
 * The 26 August noon run claimed at 12:05:02.376 and ended at 12:05:02.395 —
 * nineteen milliseconds, outcome `finished`, `prompts sent: none`. The queue
 * was `[]`, and filling it is what `noon-wake` asks for. `midnight-wake` and
 * `noon-wake` were declared in `prompt.ts`, mapped to skills, given render
 * slots, counted by `doctor` and asserted in six test files, and **no code
 * path sent either one.** Midnight hid it for weeks because its queue is
 * filled by hand and `refill` sends `queue-empty` when it runs dry; noon
 * carries `refill: false`, so an empty queue there is silence.
 *
 * This is kept out of `prompt.ts` because that file *declares* `PROMPT_KINDS`,
 * and the whole finding is that a declaration is not a producer. A file that
 * constructs a `PromptKind` is one, so it sits where
 * `every-prompt-has-a-producer.test.ts` can see it rather than inside the file
 * that test must ignore.
 *
 * **Written out rather than derived from the `-wake` suffix**, for the same
 * reason. A `PROMPT_KINDS.find` would satisfy the type checker and leave the
 * two kinds named nowhere a reader or a sweep could find them, which is the
 * state this whole change exists to end. `first-wake` is absent because it is
 * the machine's rather than a lane's: it fires once, on an empty event log,
 * whatever lane is claiming.
 */

import type { PromptKind } from './prompt.js'

/**
 * **The two names this repository shipped with, and they keep their prompts.**
 *
 * They are not a closed set any more (see `wakeFor`), but they are still a
 * mapping worth having: `midnight-wake` and `noon-wake` carry real prose about
 * a night and about a day of self-improvement, and an install that names its
 * lanes the way this one does gets them without saying so. A lane called
 * anything else gets `lane-wake`, which says the same shape of thing about a
 * lane it has never heard of.
 */
export const LANE_WAKES: Readonly<Record<string, PromptKind>> = {
  midnight: 'midnight-wake',
  noon: 'noon-wake',
}

/**
 * **Every prompt a lane may wake with, which is what `LaneConfig.wake` names.**
 *
 * A lane is the unit of *when* work runs, and until this the set of lanes was
 * closed to whatever `LANE_WAKES` happened to hold — two names, on one machine.
 * A config that declared `evening` was refused at load with a message about a
 * prompt kind, so the only way to run one lane on a different cutoff was to
 * edit another lane's `until`, claim, and put it back: a live config edit
 * racing a cron. Found 6 September at 10:07.
 *
 * `first-wake` is not here for the reason it is not in `LANE_WAKES`: it is the
 * machine's first morning rather than a lane's, and it fires beside whatever
 * wake the claiming lane sends.
 */
export const LANE_WAKE_KINDS = [
  'midnight-wake',
  'noon-wake',
  'lane-wake',
] as const satisfies readonly PromptKind[]

/**
 * The wake a lane sends, and it is **total**: every lane has one.
 *
 * Three answers in order, and the order is what keeps the two shipped lanes
 * working unchanged while admitting a third:
 *
 * 1. what the lane's own config says, when it says anything — the only way to
 *    give a lane a prompt whose name is not its own;
 * 2. the prompt named after the lane, for `midnight` and `noon`;
 * 3. `lane-wake`, which names the lane in a slot and so works for a lane this
 *    package has never heard of.
 *
 * **It used to return `null` and the config refused that lane.** That refusal
 * read as *this lane has no wake* and meant *this lane is not one of the first
 * owner's two*, which is a ceiling on the product rather than on an install: whoever
 * stands up the instance skeleton got two lanes with two fixed names whatever
 * their day looked like. What a config can still be refused for is a name that
 * cannot be a directory or a launchd label (`config.ts`), and what `doctor`
 * refuses is a lane with no queue directory or no job — which are the facts
 * that decide whether a lane can run, and neither of them is visible from here.
 */
export const wakeFor = (lane: string, wake?: PromptKind): PromptKind =>
  wake ?? LANE_WAKES[lane] ?? 'lane-wake'
