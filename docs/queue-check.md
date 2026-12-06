# Positronic queue check

## For Matthew

Check a queue file before dispatch:

```sh
positronic queue check queue.json
```

To check its planned depth, pass the lane definitions and the length of the
upcoming work window in minutes:

```sh
positronic queue check queue.json --lanes lanes.json --window-minutes 480
```

Rows need a model covered by one of the lane's `modelFamilies`; their `minutes`
field is their planned duration. A non-Claude family needs at least twice its
available slot time in queued minutes. Claude needs one times its slot time.
Rows with the same non-null `lock` share one effective slot, even when the
family has more configured slots. Every queue row must name its `lane`, as in
the existing lane check.
An underfilled family exits 1 and reports the remaining minutes. Invalid
arguments exit 2. The existing `--lanes` check without `--window-minutes`
continues to check lane caps without checking queue depth.

`--window-minutes` is the duration of the actual upcoming lane window; use the
configured wake and stop times to calculate it, including overnight windows.
Weekly usage reset is independent of the machine's local timezone: use the
provider's `resets_at` when it supplies one, with 09:00 UTC as the shared reset
when it does not. This depth check does not project provider usage or change the
reset timestamp.

The row check also reports invalid agent names, missing working directories,
and foreign targets as `queue.rowRefused`. The repo has no queue-authoring skill
or pre-commit hook to call the command; wire a direct call if either workflow
is introduced.
