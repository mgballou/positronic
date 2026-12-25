# Queue check

Check a queue file before the daemon dispatches it:

```sh
positronic queue check queue.json
```

For a file with a `rows` list, put it next to `positronic.config.json` and
name the lane on each row. The one-file check infers a missing lane when
the instance has just one. For a directory queue, the checker looks for the
config above `queue/`. Add rules to a lane in the config, for example

```json
{
  "name": "night", "on": true, "at": "23:00",
  "only": ["site", "docs"],
  "share": { "site": 50 },
  "selfWorkCapPct": 10
}
```

With these rules, every row needs a listed project. At most half the rows
can be for `site`. The checker counts rows, regardless of planned minutes.
The instance accepts either `share` or `shares` for the project percentages.
Self-work defaults to 10% on instance lanes. Set `selfWorkCapPct` to 100
to allow any amount. Use `selfWork: true` on a serialized row or
`self_work: true` on a directory row.

The daemon reads the lane files in filename order, then applicable pending
rows. It holds unlisted projects first. It then judges the remaining rows
together and admits as many as the percentages allow, since one row can make
room for another. When several selections are that large, earlier rows win. An
earlier row is held if keeping it would leave fewer rows admitted. For
example, one self-work row needs nine other allowed rows at the default cap.
The daemon reports each held row and retries it on later reads. Rows already
admitted keep their place. The directory checker counts the whole lane but
reports refusals for the file being checked. It refuses to certify a live
queue if its log has a malformed committed record or lacks a lane claim.
When older admissions lack a self-work flag, new self-work must fit even
if every unclassified admission was self-work.

A task ID belongs to its run even after a drop. To add new work, use a
fresh ID. A control-file `add` gets one final answer. The daemon judges
consecutive adds together against all prior admissions. An add refused in one poll is not retried when a later
poll brings a row that would have made room, so send it again under a new file
name. A project-changing `amend` is always judged alone.

`positronic queue release`, `move` and `add` may put a row back into a run that
already admitted it. The row keeps its first admission, so it is not counted
again. With another project or self-work flag it is new work and needs a fresh ID.

Without an instance config the one-file command still checks row validity.
An explicit `--lanes` file supplies its own rules, using `shares` and an
optional self-work cap.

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
