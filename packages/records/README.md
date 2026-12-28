# `@positronic/records`

This package is the single strict schema source for engine records. Run
`pnpm records:schema` after changing a schema. The generated Draft 2020-12
schemas are checked into `json-schema/records.schema.json`; the test suite
compares that file with the current Zod output.

The contracts are `queueRow`, `sentinel`, `controlFile`, `workRecord`,
`handoff`, `ask`, `reading`, `config`, `instanceList`, and `capabilities`. The
instance config is the single `positronic.config.json` contract used by `init`,
the CLI, and the daemon. The CLI owns the separate `CAPABILITIES.json` shape in
each instance.

## Shape sources

- Scheduled daemon lanes may name a provider `pool`. Lanes with the same pool
  share start-time concurrency and model-family caps; a lane without `pool`
  keeps its own cap group. `familyCaps` names model families and nonnegative
  active-task limits. `endsWith` names the pool whose spent line ends a run of
  the lane. The pool chain needs a window budget with a command or a supported
  runner reading. A recorded crossing closes dispatch for the rest of the run.
  Without the key, no pool ends the lane.

- Queue rows carry `id`, `budget`, `minutes`, nullable `lock`, required
  `brief`, and optional project, cwd, class, agent, pools, fragments and
  preconditions. `prFollowUp` marks a review or fix of a pull request, which no
  lane project share counts or holds; an adopted queue row gets it from
  `reviews` or `fixes`.
- Sentinels use `task`, `finished_at`, `elapsed_minutes`, `status`, `outcome`,
  `next`, `produced`, and `checks` at
  `$XDG_STATE_HOME/positronic/<name>/sentinels/<task>.json`. The core's
  `SentinelRecord.seenAt` is a daemon observation, not an agent-written file
  field, so it is not substituted for `finished_at`. Older sentinels without
  `checks` read as `checks: []`; new writes serialize the complete shape.
- Control files follow the current control kinds. Recovery answers carry
  `promptId` and `answers`.
- The work record requires an absolute `repo`. Handoff session details are a
  typed part of the work record. Ask-origin work records carry their typed ask
  part under the work record's id.
- An engine handoff is a work record with `origin: handoff`, a
  required lane, return address and typed session part: its session id, named
  stops, failed operation, startup readiness and owed report-backs. Older
  sessions without `readiness` remain valid. The `workRecord` contract reads
  and writes every origin, including handoffs.
- Readings record a runner's usage against its provider's windows.

## Config sources

`sources` in `positronic.config.json` lists what the daemon watches for
`signal` preconditions. It is optional. Each entry has its own `id`.

| `kind` | Fields | Emits |
| --- | --- | --- |
| `path` | `glob` | `file-appeared` and `file-removed` |
| `clock` | `cron` | `clock-fired` |
| `process` | `command`, optional `args` and `everyMs` | `process-exited` |

- `path`: a relative `glob` starts at the instance folder. Symlinked files and
  folders are skipped. A folder below the glob's fixed part that cannot be read
  is reported as a failure; the rest are still read, and no file under it is
  reported removed.
- `clock`: `cron` has five fields in local time (minute, hour, day of month,
  month, day of week) and takes numbers only, with `*`, lists, ranges and steps.
  `0` and `7` are Sunday. When both day fields are restricted, either one
  matching is enough. A name such as `MON` passes config validation and then
  logs `source.failed`. A matching minute with no input pass fires once at the
  next pass, however many were missed, within the same run.
- `process`: the command runs in the instance folder without a shell and is
  killed after 10 seconds. Without `everyMs` it runs once per run; with it, at
  least 1000, it runs again that long after it ends.

A failing source logs one `source.failed`, and another only after a
`source.recovered`.

## Resuming a long row

Set `minutes` to `360` for a six-hour backstop and `stateFile` to an absolute
path in the task workspace. An adopted queue uses `budget_minutes` and
`state_file`. Ask the agent in the brief to save progress there. The daemon
watches for changes without copying file contents into the log. A quiet row
can still be nudged and abandoned before its backstop.

If the row is abandoned, the run queues one replacement with its own ID,
the original brief and instructions to read the checkpoint. The replacement
has the same budget and lock requirements and cannot create another retry.
