# `@positronic/cli`

The one writer of control files. Skills and instance scripts call it and never write a control file themselves; `test/one-writer.test.ts` fails on any control writer outside this folder.

```sh
positronic <verb> --run <run id> [--instance <name>]
```

- **Verbs:** `stop`, `override-week`, `restore-week-cap`, `ground`, `unground`, read from `@positronic/records`.
- **Instance:** `--instance`, or else `POSITRONIC_INSTANCE`.
- **Where:** `$XDG_STATE_HOME/positronic/<instance>/control/`, or `~/.local/state/...` when that is unset or relative.
- **Exit codes:** `0` written, and the path is printed; `1` the record was refused or not written; `2` the command line was wrong.

All engine state for an instance lives under `$XDG_STATE_HOME/positronic/<instance>/`; when `XDG_STATE_HOME` is unset or relative, it uses `~/.local/state/positronic/<instance>/`. Run logs are in `runs/`, control files in `control/`, sentinels in `sentinels/`, handoff work in `work/`, lane readings in `readings/`, inbox notes in `inbox/`, and first-wake completion in `first-wake.json`. Machine state is shared under `$XDG_STATE_HOME/positronic/machine/` (or `~/.local/state/positronic/machine/`): locks, `instances.json`, and `machine.json`.

Each file gets its own name and is created, never replaced, through `@positronic/runtime`, so two writers at once leave two files and no lock is taken. The origin is `{ kind: 'human', via: 'cli' }`. None of these verbs answers a prompt, so none takes a prompt id; an answer is a recovery, which requires one.

Prompt answers are submitted through the same writer:

```sh
positronic answer --file <answer.json> [--instance <name>]
```

The file must be one complete `ControlFileSchema` record. Recovery answers require `promptId`; `answers` is the response text. Queue edits and recap receipts use their schema-defined shapes. The instance comes from `--instance` or `POSITRONIC_INSTANCE`. The CLI validates the file through `@positronic/runtime`, then creates a uniquely named file in the instance's control directory.

## Handoffs

```sh
positronic handoff <repo> --ask <text> [--stop-after <stop>]... [--harness <h>] [--lane <lane>] [--model <m>] [--row <queue row>] --folder <folder>
positronic handoff stop|resume|finish|retry|abandon|deliver <id> ... --folder <folder>
positronic handoffs --folder <folder>
```

Start a Codex handoff from an initialized instance, stop it at the named review point, then continue that same agent with your reply:

```sh
positronic handoff /work/project --ask 'Implement the issue and report the checks' --stop-after review --harness codex --folder /work/instance
positronic handoff stop <handoff-id> --at review --folder /work/instance
positronic handoff resume <handoff-id> --reply 'Keep the API backward compatible' --folder /work/instance
positronic handoff finish <handoff-id> --outcome 'Opened PR 123' --folder /work/instance
```

To hand off a row that waits in a queue, name it: `--row <name>` starts the handoff under the row's own name. A run holds that row while the handoff is open and never starts it. `handoff finish` finishes the row. `handoff abandon` leaves the agent open, so the lane takes the row back only once that agent is gone from Herdr: close its pane. A finished name stays finished: queue new work under a new one.

`handoff finish <id> --outcome <text> --spent <amount> [--unit <unit>]` records what the handoff spent on its integration lane, which `positronic budgets` reports. The unit defaults to the lane budget's, or USD. The lane must be declared in `integrations`. Without `--spent` nothing is recorded.

`handoff` admits the work to the integration lane that pays for its harness, claims `$XDG_STATE_HOME/positronic/<instance>/work/handoffs/<id>.json`, and checks out a detached worktree beneath the instance state directory, keyed by instance, canonical repo and record id. The command prints its path; a successful worktree remains after `finish` for review and publication. Existing target paths are refused. The configured adapter starts in the instance's named Herdr session, and its pane is read for up to three seconds. Empty screens are retried for every harness during that window. Ready screens are recorded as `verified`; an unrecorded harness screen is allowed through as `unverified` only after the same nonempty screen appears on two consecutive reads. A known login screen blocks immediately, including before stability. Refusal, choice, failed start, or a recorded adapter that remains unreadable is also stored as `blocked`; the ask is withheld and the new workspace and worktree are closed. A blocked start exits with status 1 and prints a `handoff retry` command with the configured release binary and instance folder; each retry increments the recorded start-attempt count. `stop` reads the Herdr agent state and sends Ctrl-C only while it is working; a blocked agent reports a stop failure instead of recording a completed stop. Idle and done agents receive no extra key. `resume` submits the reply to the same agent session. Stops, failures and the finish report back to the instance's chat role; a report-back that cannot be delivered stays on the record until `deliver` sends it. `handoffs` lists the open ones and whose turn each is. A successful worktree remains for review and publication. Start failures are recorded for `retry`. The CLI tests exercise detached worktree creation and the actual command entry point through fake Herdr; they do not launch a real harness or verify authenticated login readiness.
## Status

positronic status [--json] [--follow] --folder <instance folder>

`status` reads the newest run log under `$XDG_STATE_HOME/positronic/<instance>/runs/`. The terminal view shows the run summary and, after a Codex account read, its reported plan, usage windows, and banked resets. `budgets` also shows the latest account reading. `status --json` prints version 2 using `@positronic/deciding/read-model-v2.schema.json` and includes effective pool caps computed from the current instance config. Each cap also lists any model-family limits. Weekly lanes identify the schedule as the owner of their caps.

`status --follow --json` remains the version 1 run-log event stream in `@positronic/deciding/read-model-stream.schema.json`. Its snapshots and patches do not include `effectivePoolCaps`, because those caps come from the current config rather than the run log.

- **The seed is not in the log.** The run's zone and pools are frozen when it is claimed and never logged, so a replay of the log alone cannot know them. The model sets each field it cannot answer to null and names it in `unrecorded`, as a JSON pointer: `/run/zone`, `/run/deadline` (unless `run.started` or `run.until_set` logged it), `/pools/configuration`, `/window/high` and `/window/reset`.
- **`--follow` is the event stream.** It prints one JSON object per line until SIGINT or SIGTERM. The first line is `{"version":1,"kind":"snapshot","model":…}`. Each later line is `{"version":1,"kind":"patch","changes":[…]}`, where each change is a JSON Patch `replace` of one top-level section, such as `{"op":"replace","path":"/prompts","value":…}`. Apply the changes in order to keep the version 1 run-log view current. When a newer run log appears, the stream sends a new snapshot. Without `--json`, `--follow` prints the summary line each time it changes.

## Week

positronic week --folder <instance folder> [--at <ISO time>] [--started <ISO time>] [--json]

`week` prints the seven-day window as the engine reads it, so a caller asks instead of working it out again: `resetAt`, `nextResetAt`, `dayIndex`, `role` and `capPct`. It seeds a run state from the instance config the way the daemon does, and each figure comes from `@positronic/deciding` (`weekResetAt`, `nextWeekResetAt`, `dayIndexOf`, `weekCapFor`). The role is the seeded run's, not one guessed from a lane hour. `--at` defaults to now; `--started` names when a run began, which anchors `capPct` and fills `rolledAt` with the weekly reset the run has crossed (`rollCrossedBy`), or `null` while the run still holds its own window. Times must carry `Z` or an offset.

### A pool with a dollar meter and no slots

A prepaid API credit that no agent pane draws on can show beside the week. Declare it in `pools` with no slots, a `metered` budget and a reader:

```json
"pools": {
  "api-credit": {
    "concurrency": 0,
    "budget": {
      "shape": "metered",
      "reader": { "command": ["<your reader command>"] }
    }
  }
}
```

The reader is an argv array, run in the instance folder with a 10 second limit. It prints `{"leftUsd": 12.5}`; add `"stale": true`, or a reason, when it has no current figure. `week` then ends with `pool api-credit: $12.50 left`, and `--json` adds `meters: [{"pool": "api-credit", "leftUsd": 12.5}]`. A reader that fails, times out, is stale or prints no number shows `dollars left unknown` (`null` in JSON), never zero. The balance is read when the command runs, whatever `--at` says.

Such a pool takes no work. It counts as benched: it is in no runner chain, a row that names it or a pool under it is refused `pool-benched`, it is never offered as free, and no lane or weekly cap gives it a slot. A table that holds only meter pools reads as no table. Nothing is paced against the dollars. On any other pool, `concurrency: 0` only holds new starts until the cap is raised.

## Pool caps

```sh
positronic pool-cap --folder <instance folder>
positronic pool-cap --folder <instance folder> --pool codex --concurrency 4 --run <live run id>
positronic pool-cap --folder <instance folder> --lane night --pool codex --cap 0 --run <live run id>
```

Run `pool-cap` without setting flags to see each lane’s effective caps and which settings limit them. The lane’s total concurrency defaults to one. A configured pool concurrency replaces the scheduler default. When both a pool and a lane set a cap, the lower value wins.

Use `--concurrency` to change a pool across regular lanes or `--lane` with `--cap` to change it on one lane. Regular runs apply the change on the next admission tick without restarting. Set either limit to zero to hold new starts while running rows finish. Raise it to a positive whole number to resume. Weekly runs keep their schedule’s caps.

The command validates the updated config and reads it back. Pass `--run` to record the change in that live run’s log. Otherwise the first daemon to read the control file records it.

## Reminders

```sh
positronic remind add 2026-11-03 Renew the certificate
positronic remind add 2026-10-31 every month Close the books
positronic remind list
positronic remind snooze 1 2026-11-09
positronic remind done 1
```

Each reads the instance in the current directory, or the one `--folder` names. The reminders are lines in the instance folder's `reminders.md`, which a person may edit; the command does not commit it:

```md
- [ ] 1 2026-11-03: Renew the certificate
- [ ] 2 2026-10-31 every month, snoozed to 2026-11-02: Close the books
```

Lane wakes include due reminders and how late they are. Days use `TZ` or the machine's time zone. Words that start with `every day`, `every week`, `every month` or `every year` make a repeat. A snooze moves one occurrence only. Starting on the effective due date, `done` advances a repeat to its first date after today. A second completion before that date is refused.

The file accepts LF, CRLF and CR line endings. Only reminder lines, blank lines and `#` notes are valid. The commands report invalid lines and leave the file intact. Wakes use at most 8 KiB for reminder text and flag omissions. A file over 1 MiB, a read that takes longer than one second, or a nonregular file such as a pipe or symbolic link produces a warning in the wake. Use `positronic remind list` for the full list or validation errors.


## Queue checks

`positronic queue check <queue-file>` checks each task row against the shared
queue-row schema and load-time row rules, including task-agent naming, usable
working directories and target/working-directory agreement. A refused row is
reported as `queue.rowRefused` and the command exits 1. The lane capacity check
remains available as `positronic queue check <queue-file> --lanes <lanes-file>`.

## Queue proposals

```sh
positronic queue propose --lane <lane> --title <words> --brief-file <file> [--folder <instance folder>] [--cwd <task folder>]
```

`queue propose` files a brief as a row the lane's next run can start, and prints
where the row and the brief went. The row's name comes from the title and is
shared by every lane folder: the same brief again files nothing and exits 0, and
another brief under the same name exits 1. The brief must pass
`positronic brief check`, so one that names a budget is refused. `--folder`
defaults to the current folder, and `--cwd`, where the task starts, to the
instance folder.

A run files the same kind of row for a task it gives up as stuck, named
`retry-<task>-<hash>`. Its brief says what was tried and quotes the original
brief. Each lane keeps one outstanding retry per original task ID across runs.
The filing run skips its own retry and archives the row it owns in that lane if
the original attempt finishes. Retry rows cannot file another retry, even if
their Markdown brief is missing. A conflicting name is logged as a daemon fault.

## Queue edits

`positronic queue list|add|move|hold|release|drop` edits a daily lane's rows, and
`positronic run until <HH:MM>` moves the live run's cutoff. See
[docs/queue-check.md](../../docs/queue-check.md).

## Scheduler checks

See [Weekly schedules](../../docs/weekly-schedule.md) for weekly input, gates and the
real `schedule run` entry point. Checks use a scratch HOME and XDG directories.
If a supported memex is on PATH, set `POSITRONIC_MEMEX_BINARY` to its absolute
path for the full suite: the real client-recall fixture persists that value as
`recall.memex.binary`, whose config schema refuses a bare executable name.

## End a crashed run

```sh
positronic run end <run>... --folder <instance folder> [--why <text>]
```

Use this after a run's daemon has died and the run log has no `run.ended`. The command takes the run claim, refuses a live holder or an already-ended run, appends a `run.ended` event attributed to the operating-system account with outcome `crashed`, and marks rows that were still running as abandoned. `status` then reports the run as idle. A `why` note is printed in the command result.

Pass several run names to end them in one invocation. The command continues after a refusal and returns a nonzero exit status if any named run was refused. To close every dead run in the instance, use `positronic run end --all-dead --folder <instance folder>`. It prints each run it ends and skips live and already-ended runs.

`positronic lane off <lane> --folder <instance folder>` refuses while that lane has a live daemon or a run in `settling`. Add `--force` to turn it off anyway.
