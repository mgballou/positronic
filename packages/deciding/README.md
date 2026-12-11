# @positronic/deciding

The pure core: the event union, the fold over the event log (`reduce`), and `decide`, which turns a run's state and the current instant into commands and events. It reads no clock, draws no random number and does no I/O. `now` and anything random enter as arguments, and the daemon carries out what it decides.

## The boundary

- Lint (`eslint.config.js`) refuses `Date.now()`, `new Date()`, `Math.random`, `process`, Node built-ins and imports of other `@positronic/*` packages except `@positronic/records` for the shared control verb list.
- `test/purity.test.ts` checks the same rules again and bundles `src/index.ts` for a browser with esbuild.
- Identifiers such as task ids, instants and dollars are branded types from `src/primitives.ts`.
- No function may run over 80 lines.

## The reducer

`reduce.ts` keeps `EMPTY_RUN_STATE` and the checks that wrap the fold. Every event kind has its own handler under `src/reduce/`, and `FOLDS` in `src/reduce/folds.ts` binds each kind to its handler. Its type, `Folds`, rejects a missing kind or an extra one at compile time.

## The read model

`read-model.ts` projects a run log into the version 1 run-log view. `positronic status --json` wraps that view in version 2 with config-derived pool caps. `ReadModelV1` and `ReadModelV2` in `read-model-schema.ts` are separate contracts. They are written out on their own and never borrow a `RunState` type. `read-model-views.ts` copies each engine value into the version 1 view field by field. `ReadModelStreamLineV1` is one line of `status --json --follow`: a snapshot, or a patch that replaces whole top-level sections.

- **One validator.** The CLI and the tests both check output with these Zod schemas. `src/read-model.schema.json`, `src/read-model-v2.schema.json` and `src/read-model-stream.schema.json` are generated from them for other languages: run `pnpm read-model:schema` after changing the contract. `status --json` uses read model version 2 for its config-derived pool caps; the follow stream remains version 1 and projects only the run log. `test/read-model.test.ts` fails when a generated file is stale.
- **Compatibility.** Every object is closed and every field is present; a value that may be missing is `null`, never absent. Version 1 never removes, renames, retypes or redefines a field, and no enum loses a member. Any of those changes, and any new field or enum member, means a new version.

## Tests

- Property tests use fast-check: `test/properties.test.ts` and `test/adversarial/budget-arithmetic-properties.test.ts`.
- `test/fixture-23-august.test.ts` replays the night of 23 August 2026, from `test/fixtures/2026-08-23.ts`, against the five checkpoints in `test/fixtures/expected-2026-08-23.ts`.
- `test/replay-27-august.test.ts` replays the window readings of 27 August at 01:03, and shows the old admission rule and the current one disagree on them.

Both replays run in `pnpm check`, so CI runs them on every ready pull request.
