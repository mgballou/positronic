# Usage readers

A pool whose budget is a `window` can name a command that reports how much of the
plan is spent. Use one for a provider Positronic has no reader for. The daemon runs
it in the instance folder about every five minutes, and starts no new row in the
pool while a window is at or past `ceilingPct`. The daemon records the readings
so `positronic status`, `positronic budgets`, and `positronic week` show the same
figure, limit and reading time. A refused or expired answer is unknown.

```json
"pools": {
  "acme": {
    "concurrency": 2,
    "budget": { "shape": "window", "ceilingPct": 95, "reader": { "command": ["node", "acme-usage.mjs"] } }
  }
}
```

The command is a list of arguments, not a shell line. It prints one JSON object,
exits 0, and is killed after two minutes.

## A provider with a daily limit

Here `acme usage --json` stands for whatever your provider offers. It prints
`{"used": 480, "limit": 500, "resetsAt": "2026-03-02T00:00:00Z"}`.

```js
import { execFileSync } from 'node:child_process'

const usage = JSON.parse(execFileSync('acme', ['usage', '--json'], { encoding: 'utf8' }))
const percent = Math.min(100, (usage.used / usage.limit) * 100)
console.log(JSON.stringify({
  version: 2,
  windows: [{ name: 'daily', minutes: 1440, percent, resetsAt: usage.resetsAt }],
}))
```

## Version 2

`windows` lists every limit the plan has. Give each one all four fields:

| Field | Value |
| --- | --- |
| `name` | One line of up to 64 characters, different for each window. The log repeats it. |
| `minutes` | The length of the window: 60 for an hour, 1440 for a day, 10080 for a week. |
| `percent` | How much is spent, from 0 to 100. |
| `resetsAt` | When the window next resets, as epoch milliseconds or an ISO 8601 time. `null` if nobody has used it. |

Beside `windows`, two fields are optional. `readAt` says when the figure was taken, if
that was before the command ran. `stale` set to `true` or a reason says the figure is
too old to use.

## Which window stops work

The fullest one. If two are equally full, the first listed. A window whose `resetsAt`
has passed is left out.

A window of 10080 minutes is also held to its day's share, about a seventh of the week
for each day, unless the budget sets `"pace": "none"`. No other length is paced.

A row that does not start is logged as `queue.rowRefused`, with the window's name:

```json
{"kind":"queue.rowRefused","row":"row-0","why":"pool-budget-reached","pool":"acme","window":"daily"}
```

`heldBy` is there too when the limit is a five-hour window (`five-hour`), a week (`week`),
the day's share of a week (`day-share`) or a week's override (`override`).

## An answer that is refused

An unknown `version`, a missing field or a percent over 100 is refused, and no new row
starts in the pool until a later answer can be used. The log names the field:

```json
{"kind":"queue.rowRefused","row":"row-0","why":"pool-reading-unavailable","pool":"acme","detail":"windows[0].percent must be a number from 0 to 100"}
```

A pool that runs Codex asks Codex itself instead, and is refused only if that fails too.

## Version 1

An answer with no `version` is version 1, and still works:

```json
{ "fiveHourPct": 12, "weekPct": 37, "resetsAt": "2026-03-02T00:00:00Z" }
```

`resetsAt` is the week's reset. Give either percent or both. A version 1 percent may
pass 100.

A `metered` pool can supply a command that prints `{"leftUsd":12.5}`. The daemon
records the balance on the same schedule. A negative balance is allowed and a
reader can report an unknown balance by setting `stale` to `true`.
