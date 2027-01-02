# @positronic/locks

Machine-wide locks with holder tokens. Every engine on the machine, of every instance, reads and writes one folder: `$XDG_STATE_HOME/positronic/machine/locks/`, or `~/.local/state/...` when that is unset. Tests pass their own `root`.

```ts
const locks = machineLocks({ instance: 'the first instance' })
const got = await locks.acquire({ kind: 'repo', repo: '/path/to/checkout' }, { wait: 120_000 })
if (got.kind === 'held') {
  try { /* write the repo */ } finally { await got.lock.release() }
}
```

## Three kinds of lock

- **Repo lock** (`{ kind: 'repo', repo }`): the whole repo. It excludes every other lock on that repo.
- **Sub-lock** (`{ kind: 'sub', repo, paths }`): part of a repo. Two sub-locks run at once when no path of one is, or holds, a path of the other. `.` is the whole repo.
- **Resource lock** (`{ kind: 'resource', resource }`): anything else one engine at a time may use, such as a GPU or a local model server.

A repo is named by its real path, so a symlink reaches the same lock.

## The rules

- **A take writes the whole record to a draft, then hard-links it into place.** The link fails if a lock is there, and no reader sees half a record. Drafts, links and replacements go through `@positronic/runtime`.
- **Each take draws a fresh token.** Only a caller with it releases the lock or writes its heartbeat. A second release answers `absent` or `held-by-another` and removes nothing.
- **A holder is dead when its process ID is gone or the ID now belongs to a different process.** Linux compares the boot ID and kernel process start ticks. A legacy Linux lock with a live PID, or a process whose identity cannot be read, is kept. Platforms without this probe compare the start derived from `ps -o etime=` with a five-minute tolerance. A dead holder's file is removed under `<file>.takeover`, so two engines that find one dead holder do not both remove it. `clearDead(target, stale)` also removes a live holder whose record the caller's `stale` names, such as a claim from an earlier boot, by the same route.
- **The heartbeat is recorded, not enforced.** A slow holder is not a dead one, so an old heartbeat never clears a lock.
- **A lock file in any other format is refused** with `LockFormatRefused`: an older or newer format, a record with no format, or a directory (the old `mkdir` repo lock). A file in this format that fails the schema, unknown keys included, raises `LockUnreadable`. Neither is ever taken as free or removed.
- Repo and sub-locks are added, and dead ones removed, only while holding the repo's `gate.json`, held for milliseconds.

## Layout

```
resources/<name>.json
repos/<hash of real path>/repo.json
repos/<hash of real path>/sub-<token>.json
repos/<hash of real path>/gate.json
```

## The record

`src/record.ts` defines the lock record with a strict Zod schema. `packages/records` holds no record types yet; when the shared schema lands, the record moves there unchanged.

## Tests

- `test/two-engines.test.ts` bundles `test/fixtures/engine.ts` with esbuild and runs two engines in two processes on one repo. Both complete four repo-lock holds without overlap; the lock contract does not promise fair scheduling between waiting engines.
- `test/dead-holder.test.ts` clears a holder by process id and by start time, and keeps a live one.
- `test/format.test.ts` refuses older, newer and unreadable lock files.
