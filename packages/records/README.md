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
  active-task limits.

- Queue rows follow `assistant-core`'s current `Task` contract in
  `packages/core/src/queue.ts`: `id`, `budget`, `minutes`, nullable `lock`,
  required `brief`, and its optional project, cwd, class, agent, pools,
  fragments and preconditions. The older Python `QueueRow` (`name`, `kind`,
  `budget_minutes`, `cost_budget`, `extra`) is a different persisted shape;
  the Positronic task plan and current core contract take precedence.
- Sentinels use `task`, `finished_at`, `elapsed_minutes`, `status`, `outcome`,
  `next`, `produced`, and `checks` at
  `$XDG_STATE_HOME/positronic/<name>/sentinels/<task>.json`. The core's
  `SentinelRecord.seenAt` is a daemon observation, not an agent-written file
  field, so it is not substituted for `finished_at`. Older sentinels without
  `checks` read as `checks: []`; new writes serialize the complete shape.
- Control files follow the four current control kinds. Recovery answers carry
  `promptId` and `answers`, as required by ADR 0022.
- The work record requires an absolute `repo`, as proposal 008 specifies.
  Handoff session details are a typed part of the work record; the legacy
  standalone handoff record is retired. Ask-origin work records carry their
  typed ask part under the work record's id.
- An engine handoff is a work record with `origin: handoff`, a
  required lane, return address and typed session part: its session id, named
  stops, failed operation, startup readiness and owed report-backs. Older
  sessions without `readiness` remain valid. The `workRecord` contract reads
  and writes every origin, including handoffs.
- Readings follow `RunnerUsageReading` from `assistant-core/src/usage.ts`.

The cited proposals do not specify field-by-field schemas for
`workRecord`, `ask`, or the capabilities JSON twin. Those fields
are explicit in this package and should be reconciled when their owning
milestone adds its fuller contract.
