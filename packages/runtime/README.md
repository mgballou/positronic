# @positronic/runtime

The one repository layer (ADR 0022, proposal 008). Every engine record is read and written here; lint refuses direct file reads and writes in other packages, except the event log in `packages/store`.

```ts
const sentinels = repository('sentinel')
await sentinels.write(path, record)      // checked, then replaced atomically
const seen = await sentinels.read(path)  // the record, or null if no file is there
await sentinels.create(path, record)     // false if a file is already there
```

`repository(kind)` takes its schema from `@positronic/records`. `recordFile(schema)` does the same for a record with its own strict schema.

## The rules

- **A write never shows half a record.** The bytes go to a draft beside the record, are synced, and replace it with one rename; the folder is synced after. `create` hard-links the draft instead, so it fails if a file is there.
- **Every draft has its own name**: `.<file>.<pid>-<random hex>.tmp`, opened `wx`. Two writers to one record, in one process or two, never share one.
- **A record is checked before it is written.** One that fails its schema raises `RecordRefused`, and the file is not touched.
- **An unreadable file raises `RecordUnreadable`**: not JSON, failing the schema (unknown keys included), a folder, or a file the process may not open. Only a missing file reads as `null`.
- Records are written as two-space JSON with one final newline.

`@positronic/locks` takes and replaces its lock files through `createFile`, `replaceFile` and `readText`. `readBytes` reads a file whole without decoding it, under the same missing-is-`null` rule. `createFile` takes text or bytes.

## Git paths for sandboxed agents

`gitPathsFor(cwd)` runs `git rev-parse --path-format=absolute --git-common-dir --git-dir` and returns the absolute paths a Codex or Copilot start in `cwd` is granted with `--add-dir`, so the agent can fetch and commit in its own repo. The shared names (`SHARED_GIT_NAMES`: objects, refs, logs, packed-refs and its lock) sit under the common git directory; the checkout's own names (`CHECKOUT_GIT_NAMES`: index, HEAD, FETCH_HEAD, ORIG_HEAD, COMMIT_EDITMSG, logs and their locks) sit under the worktree's git directory. It never names `.git` itself, `config` or `hooks`. A `cwd` in no repository, or one that does not exist, returns `[]`, and the start goes on with no grant. `gitEnvFor` in `@positronic/deciding` adds the settings that keep a granted agent off `.git/config`. `gitGrantsFor(kind, cwd, paths)` writes a Codex start's grants relative to its `cwd` where that is shorter (`codexGitGrants`), so the launch line herdr types stays under macOS's 1,024-byte tty line limit; Copilot keeps the absolute paths.

## Tests

- `test/concurrent-writers.test.ts` records every draft 64 overlapping writes open and finds 64 names, then runs two writer processes on one record while a reader checks every read parses.
- `test/repository.test.ts` raises on each kind of unreadable file and refuses a record that fails its schema.
- `test/files.test.ts` reads and creates bytes unchanged and never replaces a file that is there.
- `test/git-paths.test.ts` reads the grant off a real checkout and a real linked worktree, checks `config` and `hooks` stay out, writes Codex's grants relative to its `cwd`, and runs `gitEnvFor`'s settings through real git.
