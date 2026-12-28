# Level-1 guards

ADR 0024 asks for a guard test for each of the 16 level-1 failure modes before
a release. One exception: a pre-release tag, one with a `-` such as `v0.1.0-rc.1`,
skips the release workflow's count of todo guards and publishes a GitHub pre-release.
The guards still run, and the shared Check jobs and the build still must pass.
A release tag without a `-` gets no exception. This table maps each mode to its
test. The mode list and order come from the project's failure-mode catalog,
which also infers FM-LN-13 as level 1 and gives it the last row.

A guard here sets up the mode's trigger and expects the designed outcome, and
fails when the rule it guards is removed. Where part of a mode's rule has no
code yet, its guard carries an `it.todo` naming that part; the last column lists them.

| Mode | Failure | Status | Guard test | Still todo |
|---|---|---|---|---|
| FM-PM-01 | The auto mode classifier refuses a step the plan needs. | Passing | `packages/deciding/test/screens/fm-pm-01-classifier-refusal.test.ts` | — |
| FM-LN-05 | A run never ends, stays open after its last row, or repeats a refused step. | Passing | `guard/level-1/fm-ln-05-a-run-that-never-ends.test.ts` | — (a lane's `endsWith` names the pool whose spent line ends it, on every pool, and the run ends `lane-ended`; a weekly lane ends with its windows instead) |
| FM-US-01 | Usage sits unspent overnight: the queue empties, a refill never lands, or a pool sits idle. | Passing | `guard/level-1/fm-us-01-usage-left-unspent.test.ts` | — (an idle pool beside a full one asks once per idle stretch, through a helper, and only when no queued row fits it; the desk still hears nothing in the 23 September case) |
| FM-US-04 | A usage reading is misread: a reissue, a new status bar, or an idle pane's old figure. | Partial | `guard/level-1/fm-us-04-usage-reading-reissue-status-bar-idle-pane.test.ts` | none as `it.todo`; the daemon marks each reading with herdr's pane state, and the weekly figure skips idle panes. Two parts have no guard: when no pane is working, the five-hour `pick` still takes an idle pane's figure, which waits on a ruling; and a changed status bar needs the daemon's screen reader, which does not exist yet |
| FM-QU-02 | A row waits on a row, a marker or a cycle that can never clear. | Passing | `guard/level-1/fm-qu-02-a-wait-that-never-clears.test.ts` | — (a live edit, a planner row and `queue check` on a rows file refuse the wait; rows read from an instance's `queue/<lane>/` files are loaded, and the run asks the desk once nothing can start) |
| FM-FS-05 | The recap is missing, wrong or empty. | Passing | `guard/level-1/fm-fs-05-the-recap-is-missing-wrong-or-empty.test.ts` | — (the published recap is rebuilt from the log on disk, with one link for each declared item; the check that a named file exists is the finished row's, before its result is accepted, and is not guarded here) |
| FM-US-05 | A pane hits a usage limit and waits on the limit menu. | Passing | `guard/level-1/fm-us-05-usage-limit-menu.test.ts` | — |
| FM-PM-02 | A task starts in a folder its harness does not trust. | Passing | `guard/level-1/fm-pm-02-untrusted-task-folder.test.ts` | — (Cursor, Copilot, OpenCode and Pi rows start only in the instance folder or a folder listed under `trustedFolders`) |
| FM-PM-03 | A dialog appears in an unattended pane. | Passing | `guard/level-1/fm-pm-03-dialog-in-unattended-pane.test.ts` | — (a screen the reader cannot name gets no keys. Refused quiet nudges are spaced and capped. The owner gets one notice, and the row and lock stay for an idle span to allow inspection) |
| FM-HP-04 | A model the person never uses spends a window other models share. | Partial | `guard/level-1/fm-hp-04-a-model-the-person-never-uses.test.ts` | explicit model on every pane: a row with no model and no work kind still starts on its harness default (blocked models are refused before they start) |
| FM-MC-03 | The disk fills. | Partial | `guard/level-1/fm-mc-03-disk-fills.test.ts` | free-space probe and large-output gate need the disk monitor |
| FM-GH-01 | CI spends the month's Actions minutes on drafts, pushes and hung runs. | Partial | `guard/level-1/fm-gh-01-ci-minutes-spent.test.ts` | workflow trigger and stale-run checks need the CI workflow seam |
| FM-PM-04 | An integration loads without its permission mode, allowlist or trust entries. | Passing | `guard/level-1/fm-pm-04-integration-permission-mode.test.ts` | — (Claude pools only, the one harness that takes a mode and allowlist; the daemon checks the argv and files before the start, not the running process) |
| FM-US-08 | A weekly reset passes, or nothing reads the weekly figure. | Passing | `guard/level-1/fm-us-08-weekly-reset-unobserved.test.ts` | — |
| FM-US-07 | The chat pane answers machine prompts at full context. | Passing | `guard/level-1/fm-us-07-machine-prompts-reach-the-chat.test.ts` | — (`chat.spendShare`, default 0.35: past it, every desk prompt goes to a helper and the recap says so in one line) |
| FM-MI-01 | A second instance opens its panes and helper in the first instance's herdr session. | Partial | `guard/level-1/fm-mi-01-a-second-instance-in-the-first-session.test.ts` | — (the helper and shared-session guards run two instances against a fake Herdr; two live herdr instances are not exercised) |
| FM-LN-13 | A control file acts on a run it was not written for, or misses the one it was. (Inferred level 1.) | Passing | `guard/level-1/fm-ln-13-a-control-file-reaches-the-wrong-run.test.ts` | — (`positronic stop` does not check that the run it names is live: a stop for no live run waits in the folder and acts on none) |
