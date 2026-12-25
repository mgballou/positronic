# Queue check

Check a queue file before the daemon dispatches it:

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
and foreign targets as `queue.rowRefused`.

For a directory queue, check the file in place before starting the lane.

```sh
positronic queue check queue/night/tasks.json
```

The checker reads a list or an object with a `tasks` list. A file in
`queue/pending/` can also contain one named row. The file location identifies
the instance folder, earlier queue files and completion records. A lock on a
directory row must agree with the repository when the row starts in the
instance folder. A worktree can use a free lock name.

A refusal exits 1 and identifies the row, file position and reason. During a
run, the run pane gets one notice listing newly refused rows together. Valid
rows can still start. Fix the listed files and check them again.

## Edit a queue

Change a daily lane's rows by command, whether or not a run is live:

```sh
positronic queue list
positronic queue add row.json --lane night --top
positronic queue move api-docs --top
positronic queue hold api-docs
positronic queue release api-docs
positronic queue drop api-docs
```

Run them in the instance folder, or name the instance with `--folder` or
`--instance`. With one instance on the machine, neither is needed. `--lane`
narrows a command to one lane. `add` needs it when the instance has more than
one lane.

| Command | What it does |
|---|---|
| `list` | Shows each lane's rows: running, waiting, held, ended or refused, and why. An open run's order comes first. |
| `add <file>` | Adds the one row the file holds, last unless `--top`, `--before <row>` or `--after <row>` says otherwise. `-` reads standard input. |
| `move <row>` | Moves it within its lane, including positions beside pending rows. Use `--lane` to assign a pending row that has no lane. |
| `hold <row>` | Writes `"hold": true` on the row. It keeps its place, and no run starts it. |
| `release <row>` | Takes the hold off. |
| `drop <row>` | Takes the row out and keeps it in `var/queue-archive/`. `queue add` takes an archived file back. |

`add`, `move`, `hold` and `release` check the row with the rules above before
they write. A row those rules refuse exits 1 and changes nothing. `drop` skips
that check, because dropping is one way to clear a refused row.

The command edits the lane's file and then tells the lane's open run. It waits
up to 20 seconds for the run to answer, and says so when the run has not read
the edit yet. A run that stopped without ending reads it if it resumes, including runs started with a custom ID. If the command reports a failed control write, the file is changed but a run may not know. Repeat the same `move`, `hold`, `release` or `drop` to finish delivering it. After a failed `add`, `move` the row instead.

A row that has started can't be moved, held or dropped. The command names the
pane to close to stop it. Dropping a row that others wait for names them and
exits 1. `--force` drops it anyway, and those rows then can't start.

A weekly lane's rows are in its schedule's own file. These commands name that
file and do not edit it.

## End a run early

```sh
positronic run until 05:30
```

The live run starts no row whose planned minutes would end after the next
05:30. Rows already running keep their full time. Name the lane with `--lane`
when more than one run is live. A later time moves the cutoff back out. The
new cutoff lasts for that run, and a restart keeps it.
