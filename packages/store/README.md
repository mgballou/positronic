# `@positronic/store`

Append-only event logs for runs. `FileEventLog` stores one JSONL file at
`<root>/runs/<run>/log.jsonl` under the named instance's XDG state directory.
`root` and `run` are supplied by the caller.
Each appended event receives the next sequential id and is synced before
`append` resolves.

```ts
const log = await FileEventLog.open(root, runId)
const event = await log.append(draft)
const state = await log.replay(seed)
await log.close()
```

## The log

- `events()` reads the committed events.
- `append(draft)` assigns the next id and adds one durable record. It fails with
  `LogUnavailable` if the file it opened is no longer the one at the log's path,
  because it was removed or replaced. Use `log.reopen()` to recover the same
  file while the original handle is still open. Use
  `FileEventLog.open(root, runId, { create: false })` at startup to require an existing log.
- `replay(seed)` folds the log onto a `RunState`. A truncated final line is
  dropped when the log opens, and replay records that it was dropped.
- `sync()` fsyncs the open file handle so a caller recovering from a failed
  `sync()` can verify durability of an already-written complete line without
  rewriting or duplicating it.
- `close()` waits for pending appends and closes the file. It is safe to call
  more than once.

The log is the run's persisted state: there is no snapshot or compaction in
this package. A write or read failure raises a typed store error.

## Tests

- `test/file-event-log.test.ts` covers append, replay, sequential ids, and
  recovery from a truncated final line.
- `test/event-id.test.ts` covers event id construction.
