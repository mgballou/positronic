# First-night runbook: an adopted instance's first night under Positronic

This page is for the day an instance that ran the old engine moves to
Positronic, and for the first night after it. It follows the adoption road map
of 4 December 2026. `docs/cutover-runbook.md` holds the full command sequence
for an instance whose own units carry Positronic's names; this page adds the
hand steps that guard against the switch's known traps, and says what to watch
on the first night.

Since that road map, Positronic itself guards against three of the traps (S2,
S3, S4 below). Do the hand step anyway: each one costs a minute and leaves you
a way back if the guard misses.

Set these first. `I` is the instance name, `F` its folder, `B` the backup
folder, `U` the user unit folder.

```sh
I=<instance>; F=<instance folder>; B=<backup folder>; U=~/.config/systemd/user
S=${XDG_STATE_HOME:-$HOME/.local/state}/positronic/$I
E=~/cutover-evidence/$(date +%F)-$I; mkdir -p "$E/units-before" "$E/skills-before"
```

## Pick the time

- Switch between two windows of a lane, not inside one (S6). A switch inside
  the night window runs nothing until the next night:
  `Lane night already ran as <date>-night in this window; nothing started.`
- Keep the instance folder still for the whole adoption, about four minutes
  (S1). Adoption hashes the folder, the backup, then the folder again, and
  refuses with `source changed while the backup was verified`. Stop the
  instance's refresh timer and wait for its service to go idle, leave the desk
  and run pane idle, and run the copy and the adoption from a shell outside
  any of the instance's sessions.

## S2: back up the skills folders before setup

`upgrade --apply`, the fix `doctor` names for a red `asking skills`, used to
replace the instance's own `asking-<instance>` skill with Positronic's short
one. It now leaves a skill that is not Positronic's alone. Before any
`init`, `upgrade` or `doctor` fix:

```sh
for d in ~/.claude/skills ~/.agents/skills; do [ -d "$d" ] && cp -a "$d" "$E/skills-before/$(echo "$d" | tr / _)"; done
sha256sum ~/.claude/skills/asking-$I/SKILL.md | tee "$E/asking-skill.sha256"
```

To keep Positronic out of a skills folder entirely, list it in
`skipSkillFolders` in `$XDG_STATE_HOME/positronic/machine/machine.json`
(absolute paths; see `docs/harness-install.md`). After setup, the hash must
match:

```sh
sha256sum -c "$E/asking-skill.sha256"
```

If it does not, copy the file back from `$E/skills-before/`.

## S3: one desk only

The old engine's desk and run pane live in herdr's default session. Adoption
now reads the old engine's `herdr.socket` and writes
`"session": "default"` when it is herdr's own socket. Before `start`:

```sh
grep '"session"' "$F/positronic.config.json"      # "session": "default"
herdr --session default agent list                 # note the desk and $I-runner panes
```

If the session is anything else, set it to `default` in
`positronic.config.json` before you run `start`. After `start`, the same list
must show one desk pane and one `$I-runner` pane, not two of each. If a second
pair appeared in another session, close that pair; do not close the old one.

Nobody has yet run `start` against the live default session where the old desk
and run pane already are. Watch this step.

## S4: stop and keep the old night unit; never replace it

The old engine's night units carry the name Positronic gives the lane's job
(`dev.positronic.$I.night.*`). `lane on` now treats a same-named unit
Positronic did not write as the legacy job: it refuses while the run pane is
silent, and otherwise stops it, keeps a copy under
`$U/positronic-staged/legacy-night/`, and writes a handover record that
`lane rollback` reads. `schedule` refuses to write over such a unit.

By hand, before `lane on`:

```sh
cp -a "$U"/dev.positronic.$I.* "$E/units-before/"
(cd "$U" && sha256sum dev.positronic.$I.*) > "$E/units-before.sha256"
systemctl --user is-enabled dev.positronic.$I.night.timer > "$E/night-timer-was.txt"
systemctl --user disable --now dev.positronic.$I.night.timer
systemctl --user is-active dev.positronic.$I.night.service   # must print inactive
```

Then, with the run pane answering:

```sh
positronic lane on night --folder "$F" 2>&1 | tee "$E/05-on-night.txt"
ls "$U/positronic-staged/legacy-night/"            # the two old unit files
grep '"state"' "$U/positronic-staged/handover-night.json"   # "handed-over"
```

Never run `positronic schedule` or a second `lane on` to "fix" a refusal, and
never delete or edit the old unit files. To go back:
`positronic lane rollback night --folder "$F"`, which writes the old units back
byte for byte and starts the old timer. If that refuses, copy the files back
from `$E/units-before/`, run `systemctl --user daemon-reload`, and enable the
old timer only if `night-timer-was.txt` says `enabled`.

## The day, in order

1. Build the release from `main` and put it first on PATH
   (`docs/cutover-runbook.md`, "An instance whose own units already carry
   Positronic's names").
2. Back up the skills folders (S2).
3. Copy the old night units aside and stop the old night (S4, first block).
4. With the folder still (S1), back up and adopt:

   ```sh
   rsync -a --delete --exclude node_modules "$F/" "$B/"
   positronic init --adopt "$F" --backup "$B" --dry-run 2>&1 | tee "$E/01-adopt-dry.txt"
   positronic init --adopt "$F" --backup "$B" 2>&1 | tee "$E/02-adopt.txt"
   ```

5. Expect a slow start (road map N2). Adoption copies the old engine's runs into
   `$S/runs/`, and each tick replays every one of their logs: on 5 December a
   daily run with 26 old runs sat at 102-103% CPU and took 2 min 24 s to start
   its first four tasks. It delays starts; it does not stop them. Leave the old
   runs where they are: other counts may read them, and moving them is untested.
6. Check the session and start (S3), then check the asking skill's hash (S2).
7. Stage, then turn the night lane on with the run pane answering (S4):

   ```sh
   positronic schedule stage --folder "$F" 2>&1 | tee "$E/03-stage.txt"
   ```

8. Check the instance's own side is in place: its control script calls
   `positronic answer` and `positronic stop` (N13), its run-log readers point
   at `$S/runs` (N14, N15), its pinned-core check is gone (S5), and the files
   adoption wrote are committed or ignored (S7). That is a change in the
   instance's repository, not in Positronic.

## The first night

At the lane's start the timer runs
`positronic schedule run --folder "$F" --lane night`. Watch the log:

```sh
tail -f "$S/runs/$(date +%F)-night/log.jsonl"
```

What should happen, in order:

- `run.claimed`, `run.started`, then `prompt.sent` `lane-wake` (N1): the run
  pane gets "Start the run for this lane", with the queue path and the number
  of rows it holds, and the skill named in `prompts.skills`. An empty night
  queue still wakes the lane.
- The run pane gets each other prompt the run asks for (`feed-queue`,
  `nothing-fits`, `window-exhausted`, `instruction-uncaptured`, `build-recap`
  and the rest), each as `prompt.sent` (N12). A failed send logs
  `prompt.undelivered` and is tried again, up to three times.
- Every pane Positronic opens carries `POSITRONIC_INSTANCE=$I`, so
  `positronic answer --file <path>` and `positronic stop --run <run>` work in
  it with no `--instance` (N13). Answers written to the instance's own control
  folder are not read: only `positronic answer` reaches the run.
- An adopted `blocked` record ends its task and the run goes on; the task's
  pane closes and its record moves to `var/dispatch/done/archive/` (N11, N10).

If the instance's budget readers report a pool near its limit, admission
refuses every row with `pool-budget-reached` (road map N8). That is the
instance's own pacing policy at work, but a first night then starts nothing.

## N14: the desk reads the recap by hand

The daemon writes the recap to `$S/recaps/<run>.json` and sends the run pane
`build-recap`, naming that path. Until the instance's recap scripts read
Positronic's runs folder, nothing else reports the night. In the morning, read
it by hand:

```sh
ls -t "$S"/recaps/ | head -3
python3 -m json.tool "$S/recaps/$(date +%F)-night.json"
grep -c '"kind":"sentinel.seen"' "$S/runs/$(date +%F)-night/log.jsonl"
grep '"kind":"run.ended"' "$S/runs/$(date +%F)-night/log.jsonl"
```

A night whose recap never appears, or whose log has no `run.ended` by the
lane's `until`, needs a look before the next lane starts.

## Not yet run the real way

The steps above ran on 5 December on a copy of a live instance and its
backup, in a scratch HOME, with stand-in herdr and systemctl, through the real
commands and at the lane's real start. Not run: real herdr panes and models,
the real systemd timer, the live instance folder, a whole night, and `start`
against a live default session that already holds the desk.
