# Cutover runbook: hand the lanes from assistant-core to Positronic

This is the operator's sequence for the adoption night. Each lane moves in one
command, `positronic lane on`, and moves back in one command,
`positronic lane rollback`. Neither command lets both dispatchers run a lane at
once. `docs/schedule-stage.md` explains what the stage compares and the order
each handover step follows; `docs/migration-shadow.md` covers what
`init --adopt` checks.

Placeholders: `<folder>` is the instance folder, `<backup>` the backup folder,
`<lane>` a lane name from `positronic.config.json`. On macOS, read
`launchctl print gui/$(id -u)/<job>` wherever this page says `systemctl`.

## Before the night

- The stage gate, the fenced handover and rollback are on `main`, and the installed `positronic` was built from that `main`.
- The legacy jobs run from `~/.config/systemd/user` (macOS:
  `~/Library/LaunchAgents`). The handover and rollback read and write that real
  directory; `--scheduler-dir` is for a dry stage only.
- Keep every command's output. Start an evidence folder and use it for each step:

```sh
E=~/cutover-evidence/$(date +%F); mkdir -p "$E"
```

## 1. Adopt

```sh
positronic init --adopt <folder> --backup <backup> --dry-run | tee "$E/01-adopt-dry.txt"
positronic init --adopt <folder> --backup <backup> | tee "$E/02-adopt.txt"
```

Lanes arrive off. Stop if either command exits non-zero.

## 2. Stage and compare

```sh
positronic schedule stage --folder <folder> | tee "$E/03-stage.txt"; echo "exit ${PIPESTATUS[0]}" >> "$E/03-stage.txt"
cp ~/.config/systemd/user/positronic-staged/staged.json "$E/03-staged.json"
sha256sum ~/.config/systemd/user/positronic-staged/* > "$E/03-staged.sha256"
```

Go on only for the lanes the output shows with no difference. A lane with no
legacy job shows a `routing` difference of its own; that does not block other
lanes. For any other difference, fix the Positronic lane (`at`, `until`, name)
or the legacy job and stage again. `lane on` refuses a lane whose stage has a
difference, or whose job changed after staging (`Schedule stage required`).

## 3. Record the legacy state

```sh
systemctl --user list-timers 'dev.assistant-core.*' | tee "$E/04-legacy-before.txt"
```

## 4. Cut over, one lane at a time

```sh
positronic lane on <lane> --folder <folder> 2>&1 | tee "$E/05-on-<lane>.txt"
cp ~/.config/systemd/user/positronic-staged/handover-<lane>.json "$E/05-handover-<lane>.json"
systemctl --user list-timers 'dev.*' | tee "$E/05-timers-<lane>.txt"
```

The command records the handover as `fencing` before stopping the lane's legacy
job. It verifies the old trigger is inactive before starting and verifying the
Positronic trigger. Check three things before the next lane:

- The output says `Lane jobs loaded`.
- `handover-<lane>.json` says `"state": "handed-over"`.
- `list-timers` shows one timer for the lane: `dev.positronic.<instance>.<lane>.timer`,
  and no `dev.assistant-core.<runner>.<lane>.timer`.

What the other outcomes mean:

| Output | State | Next step |
| --- | --- | --- |
| `Schedule stage required: …` | nothing changed | go back to step 2 |
| `Scheduler collision: …` | legacy job still runs, lane off | stop the legacy job by hand, then repeat. `lane on` then finds nothing to stop and writes no handover record, so `lane rollback` refuses this lane: back out with `positronic lane off <lane> --folder <folder>`, then `systemctl --user enable --now <legacy timer>` |
| `… Legacy job restored` | Positronic failed to start; legacy runs again, lane off | read the error, fix, repeat |
| `Run pane has not answered; legacy job … left running` | nothing changed: the legacy job still runs, lane off, no handover record | start the run pane, wait for it to answer, repeat |
| `Lane jobs held` alone, exit 0 | the lane had no active legacy job, so none was stopped; Positronic's job is written but not started; jobs for other on-lanes are also held until the pane answers | start the run pane and run `positronic schedule --folder <folder>` |
| `Lane jobs held … Legacy job restored` | the run pane stopped answering after the check; legacy runs again, lane off, record says `restored`; other on-lanes may also be held | start the run pane and repeat `positronic lane on <lane> --folder <folder>` |
| `Recovered interrupted handover` | the recorded legacy trigger is active again and the lane is off in Positronic | repeat `positronic lane on <lane> --folder <folder>` to cut over |
| `rollback-failed` in the record | Positronic is off and legacy restoration failed or could not be verified | fix the scheduler error and repeat `positronic lane rollback <lane> --folder <folder>` |

To rehearse the rollback before trusting it, cut over the first lane, roll it
back with step 5, then cut it over again. The tests run that round trip.

## 5. Roll back a lane

```sh
positronic lane rollback <lane> --folder <folder> 2>&1 | tee "$E/06-rollback-<lane>.txt"
cp ~/.config/systemd/user/positronic-staged/handover-<lane>.json "$E/06-handover-<lane>.json"
systemctl --user list-timers 'dev.*' | tee "$E/06-timers-<lane>.txt"
```

The rollback starts only the legacy jobs that `lane on` stopped for this lane,
as `handover-<lane>.json` lists them. In order, it:

1. Refuses, changing nothing, if there is no handover record or a legacy job
   file it names is gone (restore that file from `<backup>` first).
2. Records `rolling-back`, verifies the lane is saved off, and removes
   Positronic's job.
3. Asks the service manager whether Positronic's job is still active. If it is,
   the legacy job stays stopped and the command exits 1.
4. Starts the legacy job and asks again whether its trigger is active.

After an interrupted command, rerun `positronic lane rollback <lane> --folder
<folder>` to finish restoring the recorded jobs. Plain `positronic schedule`
and changes to other lanes wait for the unfinished handover to be recovered.

Success prints `Lane <lane> rolled back` and the record says `rolled-back`. If
the run pane does not answer, the rollback still hands this lane back, but it
stops the Positronic jobs of every other lane that is on, and those lanes have
no dispatcher. The command then prints `Lane jobs held`, names those lanes and
exits 1. Start the run pane and run `positronic schedule --folder <folder>`. If
the legacy job did not start, the record says `rollback-failed`, the output says
`no dispatcher runs lane <lane>`, and repeating the command is safe.

Do not use `positronic lane off` to back out of a cutover: it removes
Positronic's job but leaves the legacy job stopped, so nothing runs the lane.

## An instance whose own units already carry Positronic's names

Steps 2 to 5 assume legacy jobs named `dev.assistant-core.<runner>.<lane>`.
An instance may instead have named its own units `dev.positronic.<instance>.*`,
so that Positronic rewrites its lane units in place. Its night unit then runs
the legacy engine under the name Positronic will write, and other units of its
own (a refresh, a sweep, a broker) sit beside it. For such an instance:

- `schedule stage` finds no legacy job, so every lane shows only its own
  `routing` difference, and `lane on` does not gate on it.
- `lane on` writes no handover record, so `lane rollback` refuses. Roll back
  with `lane off` and the unit backup below.
- `lane on` overwrites the night units in place. Reconcile leaves every other
  unit under the prefix alone: it treats a unit as its own only when the unit
  carries `Description=Positronic` (PR "Reconcile only the lane jobs Positronic
  wrote").

Requires on `main`, and an installed `positronic` built from it: the
scheduled fire that boots the daemon (`schedule run` for a windowed lane), the
reconcile fix above, and the queue reader that skips folders with no
`tasks.json` (`queue/archive`, `queue/staged`).

Build the release from that `main` and put it first on PATH (any clean checkout):

```sh
node scripts/build-release.mjs ~/positronic-release
mkdir -p ~/.local/bin && ln -sf ~/positronic-release/package/bin/positronic.mjs ~/.local/bin/positronic
positronic --help | head -1    # usage: positronic <init|start|...
```

Set these first. `I` is the name `init --adopt` derives (the legacy
`agent.name` without `-runner`). The instance's herdr session is also `I`, not
`default`, so its panes open there: `herdr session attach "$I"`.

```sh
I=<instance>; F=<instance folder>; B=<backup folder>; U=~/.config/systemd/user
E=~/cutover-evidence/$(date +%F)-$I; mkdir -p "$E/units-before"
```

### Cut over the night lane

```sh
# 1. Keep the units as they are now, and whether the legacy night timer is enabled.
cp -a "$U"/dev.positronic.$I.* "$E/units-before/"
(cd "$U" && sha256sum dev.positronic.$I.*) > "$E/units-before.sha256"
systemctl --user is-enabled dev.positronic.$I.night.timer > "$E/night-timer-was.txt"
# 2. Stop the legacy night: no run of it may be live, and its timer must not fire.
systemctl --user disable --now dev.positronic.$I.night.timer
systemctl --user is-active dev.positronic.$I.night.service   # must print inactive
# 3. Back up and adopt. Read the dry run's `skipped` and `queue row` lines first.
rsync -a --delete --exclude node_modules "$F/" "$B/"
positronic init --adopt "$F" --backup "$B" --dry-run 2>&1 | tee "$E/01-adopt-dry.txt"
positronic init --adopt "$F" --backup "$B" 2>&1 | tee "$E/02-adopt.txt"
# If either adopt command refuses, nothing was adopted: fix what it names and repeat, or give the night
# back to the legacy engine now (only if night-timer-was.txt says enabled):
#   systemctl --user enable --now dev.positronic.$I.night.timer
# 3b. Start chat and the run pane. `start` records Claude folder trust before either workspace
#     opens, and it adopts a matching unnamed run pane after a Herdr restart.
positronic start --folder "$F" | tee "$E/04-start.txt"
herdr --session "$I" agent get "$I-runner"    # wait until interactive_ready is true and agent_status idle
# 4. Stage, for the record (exit 1 with one routing difference per lane is expected).
positronic schedule stage --folder "$F" 2>&1 | tee "$E/03-stage.txt"
# 5. With the run pane answering, turn the night lane on.
positronic lane on night --folder "$F" 2>&1 | tee "$E/05-on-night.txt"    # Lane jobs loaded.
# 6. Check: only the two night units changed, and they run schedule run.
(cd "$U" && sha256sum dev.positronic.$I.*) | diff "$E/units-before.sha256" - | tee "$E/06-changed.txt"
grep '^ExecStart=' "$U/dev.positronic.$I.night.service"                  # ... "schedule" "run" ... "--lane" "night"
systemctl --user list-timers dev.positronic.$I.night.timer | tee "$E/06-timer.txt"
```

At 20:30 the timer runs `positronic schedule run --folder "$F" --lane night`,
which boots the daemon for run `<date>-night` and exits when that run ends. To
start the night before 20:30, run that command by hand with `--early`, in a
pane that stays open; the 20:30 fire then prints `Lane night already runs as
<run> ... this start joins it` and exits 0. Watch the run with
`tail -f "${XDG_STATE_HOME:-$HOME/.local/state}/positronic/$I/runs/$(date +%F)-night/log.jsonl"`.

A row whose runner Positronic does not have (`agent.kind` other than `claude`,
`codex`, `pi`, `cursor`, `copilot` or `opencode`) is refused when the run loads
it, as `queue.rowRefused`, and never starts. Queue the first night's rows on a
runner Positronic has.

### Roll the night lane back

```sh
# 1. Stop every Positronic process for the lane. A start by hand with --early runs in its own pane, not in the
#    unit: end it there with Ctrl-C. Then stop the unit, and check that nothing is left.
systemctl --user stop dev.positronic.$I.night.service
pgrep -af "schedule run --folder $F --lane night" || echo "no schedule run left"   # must print: no schedule run left
positronic lane off night --folder "$F" 2>&1 | tee "$E/10-off-night.txt"
cp -a "$E/units-before/dev.positronic.$I.night.service" "$E/units-before/dev.positronic.$I.night.timer" "$U/"
systemctl --user daemon-reload
(cd "$U" && sha256sum dev.positronic.$I.*) | diff "$E/units-before.sha256" - && echo "units match the backup"
# Only if night-timer-was.txt says enabled:
systemctl --user enable --now dev.positronic.$I.night.timer
```

A stopped run logs `stopped by signal`, not `run.ended`. The agents it started
keep running in their panes, and the run's rows stay open in its log. Before the
legacy night fires, check those panes: the legacy engine may start the same rows
again. `lane off` removes only Positronic's night units. The copy puts the
legacy night units back byte for byte.

Do not rerun `positronic schedule` or `lane on` while a night runs: if the run
pane does not answer at that moment, reconcile stops the night's unit.

### Dry run, 27 Nov 2026

Run on a scratch copy of a live instance's `assistant.config.json`, `queue/`
and `skills/`, a scratch vault and `var/`, and copies of its twelve real
`dev.positronic.<instance>.*` units, in a scratch HOME and XDG. `systemctl`,
`loginctl` and `herdr` were stubs that logged each call; `positronic` was a
release built from `pos-night-boot` merged with this branch.

- The first adoption refused the queue: `queue/archive` and `queue/staged`
  read as lanes (21 problems). With the queue reader fix, the dry run printed
  `skipped queue/archive: not a lane (49 .json files)` and adopted lanes
  `night` (6 rows), `morning` (74) and `daily` (3).
- `lane on night` printed `Lane jobs loaded.`; the hash diff showed only
  `night.service` and `night.timer` changed. The calls were `daemon-reload`,
  `enable-linger` and `enable --now dev.positronic.<instance>.night.timer`.
- The fire at 18:53 printed `Lane night skipped: its window has not opened`.
  `--early` booted `2026-11-27-night`; a second start printed
  `already ran as 2026-11-27-night in this window; nothing started`.
- All six night rows were refused: they name runner `agy`, which Positronic
  does not have. The run ended empty.
- `positronic start` and the run-pane steps sent `workspace create --label <instance>`
  and `--label <instance>-runner` to session `<instance>`, then `agent start`.
  Live harness authentication was not exercised; ordinary pane starts use each
  harness's normal home.
- Rollback: the twelve units matched their backup hashes and every lane was
  off. A second `lane on` and rollback gave the same result.

## What has not been run

The CLI entry-point tests run the commands in scratch HOME and XDG directories
with a stateful service-manager fixture. They inject config and capability
write failures, kill the process during handover and rollback, and verify the
fixture sees a single dispatcher after recovery. The live lane checks remain
part of steps 4 and 5.
