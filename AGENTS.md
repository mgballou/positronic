# Positronic

Positronic is a TypeScript/pnpm monorepo for an engine, CLI, daemon skeleton, and UI renderer. The current workspace has shared record schemas, append-only run logs, locks, runtime storage, a pure decision core, and a CLI.

## Run and check

- Install with `pnpm install`; the `prepare` script sets `core.hooksPath` to `.githooks`.
- Run `pnpm check` for type checking, Vitest, ESLint, and the restricted-name scan. Quick single-file runs (`pnpm exec vitest run <file>`) are fine while iterating.
- Run the release installation smoke tests from a clean commit. They package the checkout, and `doctor` refuses a dirty build even when development builds are allowed. The same holds for `apps/cli/test/install*.test.ts`, `readme.test.ts` (which runs every install route in `SETUP.md`) and the Q guard in `pnpm check:conflicts`: on an uncommitted tree they fail with a bare `Command failed: ... positronic init`. Commit, then rerun.
- Set `POSITRONIC_NAME_LIST_FILE` to a readable, nonempty, newline-separated file outside the repository before running checks or pushing. Never print or commit that file's contents.
- Machine-specific notes for an agent belong in an untracked `CLAUDE.local.md`, which git ignores.

## Conventions

- Packages live under `packages/`; applications live under `apps/`. TypeScript uses strict mode and NodeNext modules.
- Tests live in each package's `test/` directory, with workspace-level acceptance tests in `test/`.
- Keep `packages/deciding` pure: pass time and randomness in as arguments, and avoid Node built-ins and process access.
- A `Duration` in `packages/deciding` is milliseconds. Build one with `mins()` or `secs()`, never `duration(n)` on a count of minutes.
- Route record file reads and writes through `packages/runtime`; preserve the append-only event-log contract in `packages/store`.
- Work lands as pull requests off `main`. An agent never merges its own pull request; a fresh reviewer who approves it merges it once CI passes.
- Every pull request body names the issue it closes (`Closes #N`).

## Traps

- Pushes run the name scan, `pnpm check:static` and the tests the branch can reach (`scripts/pre-push-scope.mjs`) through `.githooks/pre-push`. Hosted Check runs the full suite, so the hook never does for a change the import graph cannot see (a hook, a workflow, package.json): it notes it and leaves it to Check. A push to `main`, a missing `origin/main` or a pushed commit that is not HEAD runs the full `pnpm check`. The hook's diagnostics must never reveal a listed name.
- The name scan also covers commit messages (`commit-msg` refuses) and pull request bodies (`Check names` scans a ready pull request on each push, not on a title or body edit). Scan a body before you post or edit it: copy it into an untracked folder of a checkout, run `node scripts/check-names.mjs` there, then delete the folder.
- `writeConfig` in the CLI replaces the file without validating it. Validate the complete next config first, then read it back after writing; otherwise a refused config can make the instance unreadable.
- `pnpm check` takes a machine-wide lock (`scripts/check-serial.mjs`). When another check holds it, yours prints `another full check is running; waiting` and sits idle until that check ends. Iterate with `pnpm exec vitest run <paths>`. The wall-clock suites listed in `scripts/live-timing-tests.js` (`stepup-live`, `boot`, `cutover-e2e` and others) are excluded from the default config, so that command prints `No test files found` for them; run them with `pnpm exec vitest run --config vitest.live.config.ts <paths>`. Under load they can miss their timeouts; rerun such a file alone before you call it broken.
- A test that spawns the daemon through tsx's CLI wrapper (`node_modules/tsx/dist/cli.mjs`) and then sends SIGTERM can see exit 143 under load: the wrapper kills a child that does not report the signal within 30 ms. Spawn with `node --import tsx` instead.
- Never bypass attribution or pre-push checks with `git push --no-verify`, `git push -n`, or `git commit --no-verify`.

## Install and CI isolation

- Installation and scheduler checks must use a scratch HOME and XDG directories with stubbed external tools. Keep tests away from the user's running instances, machine locks, scheduler services, and terminal sockets. A test must not depend on `/proc`, GNU tools or the host's launchd or systemd state.
- CI runs on GitHub-hosted runners only. A public repository must never send a pull request's code to a self-hosted machine, so no workflow may name one.
- README.md is for people deciding whether to use Positronic; SETUP.md is the install guide an agent follows, and its `positronic-route` blocks are tests. package.json owns the development commands. Read a package's README before changing its public API.
