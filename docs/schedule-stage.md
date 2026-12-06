# Stage and compare the schedule before cutover

`positronic schedule stage` writes every configured lane's scheduler job to disk
without loading or enabling it, then compares each staged job with the legacy
`dev.assistant-core.<runner>.<lane>` job for the same lane and folder. It does
not start, enable, stop or disable anything. The only calls it makes to the
service manager are the read-only state probes (`systemctl --user is-active`
and `is-enabled`, or `launchctl print`) that the `lane on` refusal also uses.

```sh
positronic schedule stage --folder <instance folder> [--scheduler-dir <directory>] [--json]
```

`--scheduler-dir` replaces the real scheduler directory (`~/.config/systemd/user`
on Linux, `~/Library/LaunchAgents` on macOS). The command reads legacy jobs from
it and writes its staged jobs below it. Use a temporary directory to try the
command without touching the host.

## What it writes

Staged jobs go in `<scheduler directory>/positronic-staged/`. Neither systemd nor
launchd reads subdirectories, so nothing there can fire. The bytes are the ones
`positronic schedule` writes when the lane is on, produced by the same generator
(`jobFiles`), so enabling a lane later installs a job identical to the staged
one. `staged.json` in that folder records the SHA-256 of each file, the legacy
jobs it matched, and every difference. Staging again replaces the folder's
earlier files; a lane removed from the config leaves no staged job behind.

Staging uses the runtime path that `lane on` will use: `runtime` from the config,
else the release copy under `~/.local/share/positronic/<instance>/releases/`.
The first run therefore copies the release there, as `lane on` would.

## What it compares

Both sides pass through one reader (`schedule-parse.ts`), so the comparison reads
the files, never the config that made them.

| Field | Difference when |
| --- | --- |
| recurrence | the trigger times differ, or the legacy job is not a plain daily time (weekday, day-of-month, interval or boot timers are reported as "not a daily time") |
| timezone | the legacy job names a zone (`OnCalendar=… <zone>`, `TZ=…`) other than the host zone, which is what a staged job uses |
| next-due | the next fire time after now differs, computed in each job's own zone, or cannot be computed |
| routing | no legacy job exists for the lane in this folder; a legacy job for the lane runs in another folder; the legacy `--lane` argument names a different lane; or a legacy job in this folder has no Positronic lane |
| legacy-state | the service manager cannot be reached, so activity is unknown |

Exit status is 0 only for a full match. Any difference exits 1, prints each one
on stdout, and leaves the staged jobs on disk, still disabled. A legacy job that
is still active is not a difference (it runs until cutover); the output lists it
as `Legacy still active`, and `positronic lane on <lane>` stops it first (step 5).
`positronic schedule` still refuses while a legacy job for an enabled lane is
active (the `Scheduler collision` refusal).

## Operator sequence for the adoption night

1. Adopt: `positronic init --adopt <folder> --backup <backup>`. Lanes arrive off.
2. Stage: `positronic schedule stage --folder <folder>`. Capture stdout, the exit
   status, `positronic-staged/staged.json` and `sha256sum positronic-staged/*`.
3. Review every difference. Fix the Positronic lane (`at`, `until`, name) or
   correct the legacy job, then stage again. Do not continue until the output
   says `Comparison: matched` and the exit status is 0. Keep the matching run's
   output as the evidence that recurrence, zone, next due time and routing agree.
4. Record the legacy state: `systemctl --user list-timers 'dev.assistant-core.*'`
   (or `launchctl print gui/$(id -u)/dev.assistant-core.<runner>.<lane>`).
5. Cutover, one lane at a time: `positronic lane on <lane> --folder <folder>`.
   It refuses without a matched stage (`Schedule stage required`). It then
   hands the lane over in a fixed order:
   1. Stop and disable each active legacy job for that lane in this folder
      (`systemctl --user stop` the service, `disable --now` the timer; macOS:
      `launchctl bootout`). Other lanes' legacy jobs are not touched, and no
      legacy file is deleted.
   2. Ask the service manager again. If a legacy job is still active, it starts
      nothing, restarts what it stopped, leaves the lane off and exits 1 with the
      `Scheduler collision` message.
   3. Only then write the lane's Positronic job and enable it.
   4. If that fails, it removes the Positronic job, leaves the lane off,
      restarts the legacy jobs it stopped, and says `Legacy job restored`. If
      the Positronic job cannot be removed, the legacy jobs stay stopped and the
      message says so, so the two never run together.
   `positronic-staged/handover-<lane>.json` records the legacy files stopped and
   the state (`fencing` while work is underway, then `handed-over` or
   `restored`). Capture it, the command's
   output, and `systemctl --user list-timers 'dev.*'`: one timer for the lane.
6. Roll back a lane: `positronic lane rollback <lane> --folder <folder>`. It
   refuses, changing nothing, unless `handover-<lane>.json` exists for this
   instance and every legacy file it names is still on disk. It then turns the
   lane off, removes Positronic's job, and asks the service manager whether that
   job is still active; if it is, the legacy jobs stay stopped and it exits 1.
   Only then does it start the legacy jobs the record names and confirm they are
   active. The record ends `rolled-back`, or `rollback-failed` when a legacy job
   would not start (no dispatcher runs the lane; repeating is safe). Capture the
   output, the record and `list-timers`. `lane off` alone leaves the legacy job
   stopped. `docs/cutover-runbook.md` is the night's checklist.

## Not covered

- This command never enables a lane. `positronic lane on` refuses a lane that a
  legacy job also runs, with `Schedule stage required: <reason>`, unless a stage in the real scheduler
  directory (not a `--scheduler-dir` copy) reported no difference, belongs to this
  instance and still matches the lane's job. Only differences for that lane count, so a lane with no legacy job does not
  block one that has a legacy job. A lane whose `at` or runtime path
  changed after staging needs a new stage. The check compares the lane's trigger
  file only (the plist, or the timer), so a changed `PATH` in a systemd service
  does not count as a change. Adding or editing a legacy job for the lane
  invalidates the comparison. Stage again before enabling the lane.
  The fenced handover is step 5 and its rollback is step 6. The gate applies only to a lane that a legacy
  `dev.assistant-core.*` job also runs in the instance folder. A new instance
  with no such job has nothing to hand over and needs no stage.
- Tests use stubbed service tools and a scratch HOME. No live scheduler, real
  legacy job or adoption night ran.
- The legacy `until` window and the legacy config's cron are not read; only the
  installed jobs are compared.
