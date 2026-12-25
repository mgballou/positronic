# Set up Positronic

This file is for an agent. Hand it over with "set this up for me". Each step is a
command to run and the output that proves it worked. Stop at the first step that
fails, and tell the person which step and what it printed.

Run every block in a POSIX shell. Shell state does not carry between separate tool
calls, so set the variables from step 2 (plus `POSITRONIC_VERSION` and `PATH` from
step 3 once installed) again at the start of each block that uses them.

## 1. Check what the machine has

```sh
uname -s                         # Linux or Darwin
node --version                   # v24, v25 or v26
git config user.name             # prints a name
git config user.email            # prints an address
herdr --version                  # prints a version
gh auth status                   # "Logged in to github.com"
```

Then check the harness the person will chat with, and any they want tasks to run on.
Each must be installed and signed in under its normal home:

| Harness | Check |
| --- | --- |
| Claude Code | `claude --version` |
| Codex | `codex --version` |
| Cursor | `agent --version` |
| GitHub Copilot CLI | `copilot --version` |
| pi | `pi --version` |
| OpenCode | `opencode --version` |
| Antigravity | `agy --version` |

If a check fails, stop and tell the person what to install:

- Node 24 to 26 from nodejs.org or their version manager.
- herdr from <https://herdr.dev>.
- The GitHub CLI from <https://cli.github.com>. The person runs `gh auth login` themselves.
- A missing Git name or email: ask the person, then run `git config --global user.name "<name>"`
  and `git config --global user.email "<email>"`.

On Windows, all of this runs inside WSL2. Scheduled lanes there also need systemd turned on
in `/etc/wsl.conf`.

## 2. Ask the person for five answers

Init asks five questions. Ask the person, then set these:

| Variable | Question | Example |
| --- | --- | --- |
| `INSTANCE_NAME` | A short lowercase name for the assistant | `nova` |
| `INSTANCE_FOLDER` | An empty absolute folder for its files | `$HOME/nova` |
| `CHAT_HARNESS` | The harness they talk to it on | `claude` |
| `TASK_HARNESSES` | Harnesses for task agents, comma-separated; empty means the chat harness | `claude,codex` |
| `LANES` | Scheduled work windows as `name@HH:MM-HH:MM`, comma-separated, or `none` | `none` |

Start with `LANES=none`. Step 5 adds a lane once the instance is running.

```sh
export INSTANCE_NAME=nova INSTANCE_FOLDER="$HOME/nova" CHAT_HARNESS=claude TASK_HARNESSES= LANES=none
```

## 3. Download a release and install

Read the newest published release (including pre-releases, excluding drafts) from GitHub without the leading `v`,
and confirm it has the package:

```sh
export POSITRONIC_VERSION=$(gh release list --repo mgballou/positronic --exclude-drafts --limit 1 --json tagName --jq '.[0].tagName | sub("^v"; "")')
test -n "$POSITRONIC_VERSION"
gh release view "v$POSITRONIC_VERSION" --repo mgballou/positronic --json assets --jq '.assets[].name'
```

Go on only if the output includes `positronic-<version>.tgz`. If the release has no
package, stop: there is nothing to install.

Download it, install, and check. Init feeds the five answers in from step 2:

<!-- positronic-route: {"name":"download","expected":["green config","green chat"],"needsInstall":false} -->
```sh
gh auth status
mkdir -p positronic-download
gh release download "v$POSITRONIC_VERSION" --repo mgballou/positronic --pattern "positronic-$POSITRONIC_VERSION.tgz" --dir positronic-download --clobber
export POSITRONIC_TARBALL="$PWD/positronic-download/positronic-$POSITRONIC_VERSION.tgz"
printf '%s\n' "$INSTANCE_NAME" "$INSTANCE_FOLDER" "$CHAT_HARNESS" "$TASK_HARNESSES" "$LANES" | npx --yes --package "$POSITRONIC_TARBALL" positronic init
export PATH="$HOME/.local/share/positronic/$INSTANCE_NAME/releases/$POSITRONIC_VERSION/bin:$PATH"
positronic doctor --folder "$INSTANCE_FOLDER"
```

**Check:** every doctor line starts with `green` or `warn`. A `red` line prints its own
fix: apply it and run doctor again. A `warn` line does not fail doctor; read its fix to the
person. Add `"$HOME/.local/share/positronic/$INSTANCE_NAME/releases/$POSITRONIC_VERSION/bin"`
to your shell profile so `positronic` stays on `PATH` in new terminals.

Init does all of this in one go: it makes the folder a Git repository, writes
`positronic.config.json`, installs the asking skill into each harness, starts the chat in
a herdr session named after the instance, and runs the first wake. Pass `--remote <url>` to
init to push the instance's commits somewhere; without it, init prints
`No remote: commits stay on this disk`.

If the tarball is already on disk, set `POSITRONIC_VERSION` (without the `v`) and
`POSITRONIC_TARBALL` to its absolute path, then run:

<!-- positronic-route: {"name":"install","expected":["Installed nova","green config","green chat"],"needsInstall":false} -->
```sh
printf '%s\n' "$INSTANCE_NAME" "$INSTANCE_FOLDER" "$CHAT_HARNESS" "$TASK_HARNESSES" "$LANES" | npx --yes --package "$POSITRONIC_TARBALL" positronic init
export PATH="$HOME/.local/share/positronic/$INSTANCE_NAME/releases/$POSITRONIC_VERSION/bin:$PATH"
positronic doctor --folder "$INSTANCE_FOLDER"
```

To see what init would do first in an empty folder, run it with `--dry-run`, then for real:

<!-- positronic-route: {"name":"dry-run","expected":["Dry run:","green config","green chat"],"needsInstall":false} -->
```sh
printf '%s\n' "$INSTANCE_NAME" "$INSTANCE_FOLDER" "$CHAT_HARNESS" "$TASK_HARNESSES" "$LANES" | npx --yes --package "$POSITRONIC_TARBALL" positronic init --dry-run
printf '%s\n' "$INSTANCE_NAME" "$INSTANCE_FOLDER" "$CHAT_HARNESS" "$TASK_HARNESSES" "$LANES" | npx --yes --package "$POSITRONIC_TARBALL" positronic init
export PATH="$HOME/.local/share/positronic/$INSTANCE_NAME/releases/$POSITRONIC_VERSION/bin:$PATH"
positronic doctor --folder "$INSTANCE_FOLDER"
```

## 4. Hand the chat to the person

Some harnesses need a one-time folder trust step that only a person can take. Init prints
it; pass it on word for word.

Tell the person to attach with `herdr session attach <instance name>`. The chat's first
wake asks them about their work and what the instance may read, then ends with the
instance's own tests green.

If the chat is not running (after a reboot, say), start it again:

<!-- positronic-route: {"name":"start","expected":["uses codex","green config","green chat"],"needsInstall":true} -->
```sh
positronic start --folder "$INSTANCE_FOLDER"
positronic doctor --folder "$INSTANCE_FOLDER"
```

**Check:** the output names the chat harness (`uses <harness>`) and doctor is green.

## 5. Add a lane (optional)

A lane is a daily window, such as overnight, in which Positronic starts queued work on
its own. Only add one if the person asks for it. Add an entry to the `lanes` array in
`$INSTANCE_FOLDER/positronic.config.json`, for example:

```json
{"name":"night","at":"23:00","until":"07:00","on":false}
```

Times are the machine's local time. `until` before `at` crosses midnight.

A lane can also end on a budget. Add `"endsWith":"<pool>"`, naming a pool in `pools` that has
a readable `window` budget in its pool chain. Use a window reader command or a pool whose
resolved runner is Claude or Codex. Once the run records that the budget reached its
`ceilingPct`, it starts nothing new on any pool, even if usage resets while running tasks
finish. It writes its recap and ends with the outcome `lane-ended`. Without the key, a spent
pool holds rows that depend on it. A lane with a `weekly` schedule ends with its windows and
takes no `endsWith`.

Then, with the chat running, turn the lane on:

<!-- positronic-route: {"name":"lane-on","expected":["Lane jobs loaded","green config","green chat"],"needsInstall":true,"laneConfigured":true} -->
```sh
positronic lane on night --folder "$INSTANCE_FOLDER"
positronic doctor --folder "$INSTANCE_FOLDER"
```

**Check:** the output says `Lane jobs loaded`. On Linux that is a systemd user timer; on
macOS, a LaunchAgent. If the jobs are held, the run pane has not answered yet: start the
chat (step 4) and run `positronic schedule --folder "$INSTANCE_FOLDER"`.

To turn a lane off again:

<!-- positronic-route: {"name":"lane-off","expected":["No lane jobs.","green config","green chat"],"needsInstall":true,"laneConfigured":true} -->
```sh
positronic lane on night --folder "$INSTANCE_FOLDER"
positronic lane off night --folder "$INSTANCE_FOLDER"
positronic doctor --folder "$INSTANCE_FOLDER"
```

To write and load the timers again, after a config edit or once a held run pane answers:

<!-- positronic-route: {"name":"schedule","expected":["No lane jobs.","green config","green chat"],"needsInstall":true} -->
```sh
positronic schedule --folder "$INSTANCE_FOLDER"
positronic doctor --folder "$INSTANCE_FOLDER"
```

At the lane's `at` time the timer runs `positronic schedule run --folder <folder> --lane <lane>`.
That command starts the run and exits when the run ends. Run it by hand with `--early` to start
a window ahead of time.

On a release candidate, the command first looks on GitHub for a newer one. It installs that
release, runs its `positronic doctor`, and starts the run on it. If the download, the install or
doctor fails, the run starts on the release you had, and the `run.started` line of the run log says
why. It installs nothing while a run is live, or when it resumes a run that has already started.
Old releases stay on disk.

For a week split into titled runs, see [docs/weekly-schedule.md](docs/weekly-schedule.md).

Nobody has recorded how Cursor, Copilot, OpenCode and Pi ask about folder trust, so a lane
starts a row on one of them only in the instance folder or in a folder listed under
`trustedFolders`. Any other such row waits, and the hold names its folder. To let rows run
in another folder, add its absolute path to `trustedFolders` in
`$INSTANCE_FOLDER/positronic.config.json`, for example:

```json
"trustedFolders": ["/home/you/projects/site"]
```

## 6. Later: rename, upgrade, rerun

### Rename an instance

Save any conversation you need and wait for runs to end and both panes to be idle.
Stop any running weekly scheduler for the instance. Use a separate shell. Preview the changes, then apply them with the same folder.

```sh
positronic rename orbit --folder "$INSTANCE_FOLDER" --check
positronic rename orbit --folder "$INSTANCE_FOLDER"
```

The folder and Herdr session stay put. Rename starts fresh chat and runner panes
with the new environment and closes the old ones. It moves state and releases,
updates the machine list and peer permissions, refreshes generated skills and
capabilities, and replaces complete installations of configured lane and recall
jobs. Repair missing scheduler files before renaming. Edited skills stay where
they are. Review any local references to the old name.

Set `INSTANCE_NAME` to the new name. If your shell uses the release directory
directly, update its PATH to the new runtime directory printed by rename.
Run `positronic doctor --folder "$INSTANCE_FOLDER"` to check the result.

If a step fails, rename tries to restore the installation. After an interruption,
repeat the command with the same name and folder using the installed command link
to finish recovery. A shell that points directly into the old release directory
may lose that path during the move. If recovery reports
that it restored the old name, run it once more to apply the rename. A restarted
pane cannot restore a closed conversation.

### Upgrade or rerun

To upgrade, download the new release as in step 3, then preview and apply it. Upgrade
keeps the person's own edits and prints the skeleton's differences; show them to the
person. While a run is active, `--apply` changes nothing and exits 75; run it again when
the run ends.

<!-- positronic-route: {"name":"upgrade","expected":["Upgrade applied","green config","green chat"],"needsInstall":true} -->
```sh
npx --yes --package "$POSITRONIC_TARBALL" positronic upgrade --folder "$INSTANCE_FOLDER" --apply
export PATH="$HOME/.local/share/positronic/$INSTANCE_NAME/releases/$POSITRONIC_VERSION/bin:$PATH"
positronic doctor --folder "$INSTANCE_FOLDER"
```

To change the five answers, rerun init with the same name and folder. Choosing no lanes
removes stale jobs; the person's edits to the instance files stay.

<!-- positronic-route: {"name":"rerun","expected":["No lane jobs.","green config","green chat"],"needsInstall":true} -->
```sh
printf '%s\n' "$INSTANCE_NAME" "$INSTANCE_FOLDER" "$CHAT_HARNESS" "$TASK_HARNESSES" "$LANES" | positronic init --force
positronic doctor --folder "$INSTANCE_FOLDER"
```

After the person changes the config or a harness's MCP servers, refresh the instance's
capability list; doctor refuses a stale one:

```sh
positronic capabilities --folder "$INSTANCE_FOLDER"
```

## For contributors: install from a checkout

To try an unreleased skeleton, point `DEVELOPMENT_SKELETON` at a checkout's `skeleton`
folder and pass it to init. Init warns that it is a development build.

<!-- positronic-route: {"name":"development","expected":["green config","green chat"],"needsInstall":false} -->
```sh
printf '%s\n' "$INSTANCE_NAME" "$INSTANCE_FOLDER" "$CHAT_HARNESS" "$TASK_HARNESSES" "$LANES" | npx --yes --package "$POSITRONIC_TARBALL" positronic init --from "$DEVELOPMENT_SKELETON"
export PATH="$HOME/.local/share/positronic/$INSTANCE_NAME/releases/$POSITRONIC_VERSION/bin:$PATH"
positronic doctor --folder "$INSTANCE_FOLDER"
```

The routes in this file run in CI against a packed release (`apps/cli/test/readme.test.ts`),
so a step that stops working fails the build.
