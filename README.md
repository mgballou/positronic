# Positronic

Positronic releases are published at [mgballou/positronic](https://github.com/mgballou/positronic/releases). Download the release tarball below; installation needs no clone, build, pnpm, or corepack.

The engine provides shared record schemas, atomic storage, an append-only run log,
machine-wide locks, and a pure decision core. M2 installs the CLI, instance
skeleton, skills, chat and scheduler. The daemon dispatches queued work to its
configured harness and supervises the resulting task panes.

One repo, `positronic`, holds the engine, CLI, instance skeleton, skills, and any UI renderer. One release has one version. The instance skeleton ships inside the release at the engine's version.

Use Node 24, 25, or 26 for `pnpm check` and pushes; both stop before running tests on an unsupported Node version. Run `pnpm check` to type-check the workspace, run Vitest, lint, and scan for restricted names. Set `POSITRONIC_NAME_LIST_FILE` to a readable, newline-separated file outside this repository before running the check. The list stays outside the repository.

## Packages

- `packages/records` — strict schemas for engine records and generated JSON Schemas.
- `packages/store` — append-only per-run event logs, with event ids and replay.
- `packages/locks` — machine-wide repo, sub-path, and resource locks.
- `packages/runtime` — schema-checked record repositories and atomic file operations.
- `packages/deciding` — pure event reduction and decisions for a run.
- `apps/cli` — command-line writer for control files.
- `apps/daemon` — lane daemon for control-file polling, task dispatch, harness starts, and pane supervision.

## Run a development lane

Start the daemon with an instance config directory, enabled lane name, and run
id. It reads the instance's control files and polls once per second. Add
`--until HH:MM` to give the run its own deadline in place of the lane's: the
next time that clock reads HH:MM.

```sh
pnpm --filter @positronic/daemon start -- --config /path/to/instance --lane night --run overnight-2026-11-04
```

Run the check with a name-list file outside this repository:

```sh
POSITRONIC_NAME_LIST_FILE=/path/to/name-list.txt pnpm check
```

`pnpm install` sets `core.hooksPath` to `.githooks`, so `git push` runs a changed-only check first:
the name scan, `pnpm check:static` (typecheck, lint and the fast guards), then `vitest related` on
the branch's delta from `git merge-base HEAD origin/main`. It lists live tests with
`vitest list --config vitest.live.config.ts --changed origin/main --filesOnly` and runs only those
files serially; unrelated changes run no live suite. Hosted Check runs the full suite on every PR,
so the hook never runs it a second time for a delta the import graph cannot see (package files, the
lockfile, config, hooks, workflows, scripts, test helpers, fixtures, non-TypeScript files): it prints a
note, still runs the tests that import a changed script or helper or name a changed fixture, and leaves the
rest to Check. `scripts/pre-push-scope.mjs` lists those cases. A push to `main` runs the full `pnpm check`,
since Check runs only on pull requests; so does an unknown scope (no `origin/main`, or a pushed commit that
is not HEAD). Install code changes also run
`apps/cli/test/install*.test.ts`.
Set `POSITRONIC_PRE_PUSH_FULL=1` before `git push` to intentionally run the full check on a feature branch.
The push stops when a check fails or no name list is configured. See `docs/name-scan.md` for what the name scan reads.


Titled weekly runs, device gates, the shared concurrency policy, and their
foreground/background commands are documented in [Titled runs](docs/titled-runs.md).

## Install routes

Get the release tarball first using the access route below. Set
`POSITRONIC_TARBALL` to its absolute path, `POSITRONIC_VERSION` to its version,
`INSTANCE_NAME` to the name you choose, and `INSTANCE_FOLDER` to the absolute
folder you choose. Node 24–26, git identity, Herdr, and your chosen logged-in
harness are prerequisites. Recall is off unless configured; enabling it needs
memex and an explicit recall root.

Init asks exactly five questions: name, folder, chat harness, task harnesses,
and lanes (default none). It creates your own session and prints the chosen
harness, any folder trust step, and the attach and restart recipes. Ordinary
panes use the harness's usual home and existing sign-in; explicit integration
roots select another account. A blocked startup refuses success. The first
wake asks about your responsibilities and scope, then ends with the instance
suite green.

Each route below ends with doctor. Every doctor line must say `green`; every
red line prints its fix. A `warn` line names a problem that does not fail
doctor and prints its fix too: two instances that share one provider account
warn until each records its own spend with `positronic usage record`, and
`positronic budgets` then shows what each instance recorded. These commands and
predictions are executed in CI.

<!-- positronic-route: {"name":"install","expected":["Installed nova","green config","green chat"],"needsInstall":false} -->
```sh
npx --yes --package "$POSITRONIC_TARBALL" positronic init
export PATH="$HOME/.local/share/positronic/$INSTANCE_NAME/releases/$POSITRONIC_VERSION/bin:$PATH"
positronic doctor --folder "$INSTANCE_FOLDER"
```

To check before installing, use the same five answers for both invocations:

<!-- positronic-route: {"name":"dry-run","expected":["Dry run:","green config","green chat"],"needsInstall":false} -->
```sh
npx --yes --package "$POSITRONIC_TARBALL" positronic init --dry-run
npx --yes --package "$POSITRONIC_TARBALL" positronic init
export PATH="$HOME/.local/share/positronic/$INSTANCE_NAME/releases/$POSITRONIC_VERSION/bin:$PATH"
positronic doctor --folder "$INSTANCE_FOLDER"
```

Init makes the instance folder a git repository before it loads any lane job.
Pass `--remote <url>` on a new install to add it as `origin` before the first
lane job loads. Without it, init prints `No remote: commits stay on this disk`
and the command that adds one.

Developers can explicitly choose a skeleton folder with `DEVELOPMENT_SKELETON`.
This prints a warning. Normal installs use the skeleton inside the release.

<!-- positronic-route: {"name":"development","expected":["green config","green chat"],"needsInstall":false} -->
```sh
npx --yes --package "$POSITRONIC_TARBALL" positronic init --from "$DEVELOPMENT_SKELETON"
export PATH="$HOME/.local/share/positronic/$INSTANCE_NAME/releases/$POSITRONIC_VERSION/bin:$PATH"
positronic doctor --folder "$INSTANCE_FOLDER"
```

For an existing instance, keep the same name and folder when rerunning. Choosing
no lanes removes stale jobs and preserves personalized skeleton files.

<!-- positronic-route: {"name":"rerun","expected":["No lane jobs.","green config","green chat"],"needsInstall":true} -->
```sh
positronic init --force
positronic doctor --folder "$INSTANCE_FOLDER"
```

Run upgrade from the new release. It prints skeleton differences and preserves
instance edits. Review those differences before integrating them.

While a run of the instance is active, `upgrade --apply` changes nothing and
exits 75, naming the run. Run it again after the run ends. Without `--apply` it
still previews.

<!-- positronic-route: {"name":"upgrade","expected":["Upgrade applied","green config","green chat"],"needsInstall":true} -->
```sh
npx --yes --package "$POSITRONIC_TARBALL" positronic upgrade --folder "$INSTANCE_FOLDER" --apply
export PATH="$HOME/.local/share/positronic/$INSTANCE_NAME/releases/$POSITRONIC_VERSION/bin:$PATH"
positronic doctor --folder "$INSTANCE_FOLDER"
```

Attach with `herdr session attach <name>`. The restart recipe printed by init is:

<!-- positronic-route: {"name":"start","expected":["uses codex","green config","green chat"],"needsInstall":true} -->
```sh
positronic start --folder "$INSTANCE_FOLDER"
positronic doctor --folder "$INSTANCE_FOLDER"
```

For a lane you have configured (replace `night` with its name), `lane on` creates
jobs, held until the run pane answers. `lane off` removes them. A lane taking over
from a legacy engine's job hands back with `lane rollback`; see
`docs/cutover-runbook.md`. With no configured
lane, no timer runs. To configure this example, put
`{"name":"night","at":"23:00","until":"07:00","on":false}` in the config's
`lanes` array. Lanes with the same optional `pool` share daemon start-time
concurrency and model-family caps; a lane without a pool name has its own cap
group. Turning it on and off is checked with the same doctor:

<!-- positronic-route: {"name":"lane-on","expected":["Lane jobs loaded","green config","green chat"],"needsInstall":true,"laneConfigured":true} -->
```sh
positronic lane on night --folder "$INSTANCE_FOLDER"
positronic doctor --folder "$INSTANCE_FOLDER"
```

<!-- positronic-route: {"name":"lane-off","expected":["No lane jobs.","green config","green chat"],"needsInstall":true,"laneConfigured":true} -->
```sh
positronic lane on night --folder "$INSTANCE_FOLDER"
positronic lane off night --folder "$INSTANCE_FOLDER"
positronic doctor --folder "$INSTANCE_FOLDER"
```

### Daily lanes on Linux and WSL2

On Linux, including WSL2 with systemd enabled, `positronic lane on <name>` installs
a systemd user service and daily timer. It does not use the macOS LaunchAgents
directory. Lane times use the machine's local timezone, so configure WSL to use
the timezone the schedule names (for example, `America/New_York` for Eastern).

For a lane that starts at 11:00 and ends its work window at 07:00 the next day,
configure the instance's `lanes` entry as:

```json
{"name":"daily","at":"11:00","until":"07:00","on":false}
```

Start the chat and run panes with `positronic start --folder "$INSTANCE_FOLDER"`, wait for the run pane to answer, and enable the lane:

```sh
positronic lane on daily --folder "$INSTANCE_FOLDER"
positronic schedule --folder "$INSTANCE_FOLDER"
positronic doctor --folder "$INSTANCE_FOLDER"
```

At 11:00 the daily timer runs `positronic schedule run --folder <folder> --lane daily`,
which boots the daemon for that window's run and exits when the run ends. The configured
`until` closes the lane window at 07:00, leaving 07:00–11:00 for review. To start a
window early, run that command by hand with `--early`; the timer's fire then finds the
run live, or ended, and exits 0 without starting a second one. Use
`positronic lane off daily --folder "$INSTANCE_FOLDER"` to disable future
wakes. `lane on` requires a ready run pane; if jobs are held, bring up the pane
and rerun `positronic schedule`.

The generated Linux service explicitly includes the user's `.local/bin`,
`.npm-global/bin`, and pnpm home/bin directories in PATH. Set `PNPM_HOME` for a custom pnpm installation;
otherwise it uses the XDG or platform default, even from a minimal scheduling shell.

To prove the Linux timer with a short live run, execute
`node scripts/live-systemd-lane-proof.mjs` from the repository root on the
target host. It builds a scratch Positronic release, schedules a uniquely named
test lane for the next minute boundary, waits for the real user systemd timer
to invoke the real `schedule run` entry point, checks that it booted and ended a
daemon run, prints the run's event kinds and the unit result,
then disables the timer and removes only its own temporary unit links. It
requires an active `systemctl --user` manager and uses a scratch instance and
stub Herdr/loginctl commands; it never opens the live configured instance. The
proof needs no pnpm command. It uses Node 24–26 from `PATH`, or downloads and
checksum-verifies Node 24.22.2 under `~/.local/share/positronic/toolchains`
without sudo. It ends with a plain `PASS:` or `FAIL:` line.

With no lane configured, `schedule` confirms that state:

<!-- positronic-route: {"name":"schedule","expected":["No lane jobs.","green config","green chat"],"needsInstall":true} -->
```sh
positronic schedule --folder "$INSTANCE_FOLDER"
positronic doctor --folder "$INSTANCE_FOLDER"
```

`positronic --help` and each command's `--help` exit successfully. After config
or harness MCP changes, run `positronic capabilities --folder "$INSTANCE_FOLDER"`
to refresh CAPABILITIES.md and its JSON twin; doctor refuses stale output.

## Download a release

Install GitHub CLI if needed and set
`POSITRONIC_VERSION` to the version shown on the repository's
[Releases page](https://github.com/mgballou/positronic/releases), without the `v`.
Set `INSTANCE_NAME` and `INSTANCE_FOLDER` to the answers you will give init.
Before downloading, confirm that the release has the matching asset:

```sh
gh release view "v$POSITRONIC_VERSION" --repo mgballou/positronic --json assets --jq '.assets[].name'
```

Continue only if the output includes
`positronic-$POSITRONIC_VERSION.tgz`.

On a fresh Linux machine, this route also needs Node.js 24, 25, or 26 (including
`npx`), Git with a configured author name and email, Herdr, and the selected
chat and task harnesses installed and signed in under their normal homes.
GitHub CLI must be authenticated for the download. No systemd setup is needed for install,
doctor, or first wake; Linux systemd user services are needed only if you enable
daily lanes. If the release has no usable tarball, stop here: there is no
artifact to install.

Then run this complete route:

<!-- positronic-route: {"name":"download","expected":["green config","green chat"],"needsInstall":false} -->
```sh
gh auth login --hostname github.com
mkdir -p positronic-download
gh release download "v$POSITRONIC_VERSION" --repo mgballou/positronic --pattern "positronic-$POSITRONIC_VERSION.tgz" --dir positronic-download
export POSITRONIC_TARBALL="$PWD/positronic-download/positronic-$POSITRONIC_VERSION.tgz"
npx --yes --package "$POSITRONIC_TARBALL" positronic init
export PATH="$HOME/.local/share/positronic/$INSTANCE_NAME/releases/$POSITRONIC_VERSION/bin:$PATH"
positronic doctor --folder "$INSTANCE_FOLDER"
```

If GitHub returns 404, check the version and `gh auth status`. Until the first release is published, the download
route has no artifact to fetch; the release pipeline produces that artifact.
Npm publication is a later decision. Once published, the equivalent entry point
is `npx positronic init`, using its own bundled skeleton at its own version.
