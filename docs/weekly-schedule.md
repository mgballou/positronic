# Weekly schedules

A weekly schedule splits a lane's week into titled runs. Each run has its own
window and its own kinds of work, and a planner file feeds rows into it. This
page covers Linux, including WSL2 with systemd.

Put the schedule in a file the instance can read, for example
`~/assistant/schedule/weekly.json` (expand `~` in command arguments and config paths):

```json
{
  "version": 1,
  "zone": "America/New_York",
  "workTypes": ["design", "research", "code", "review"],
  "gpuProbe": ["nvidia-smi", "--query-gpu=memory.used,utilization.gpu", "--format=csv,noheader,nounits"],
  "windowsMemoryExecutable": "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe",
  "offload": ["python3", "/home/you/assistant/scripts/offload.py"],
  "runs": [
    {"id":"design-lab", "title":"Design lab", "days":[1], "at":"09:00", "until":"13:00", "workTypes":["design","research"]},
    {"id":"code", "title":"Code", "days":[1], "at":"13:00", "until":"17:00", "workTypes":["code","review"]}
  ]
}
```

Days are Sunday `0` through Saturday `6`; add days or runs for the rest of the
week. Times are local to `zone`, accept `HH:MM` or `HH:MM:SS`, and use half-open
windows: the cutoff belongs to the successor. `until <= at` crosses midnight
(equal times mean 24 hours). Windows cannot overlap, including Sunday into
Monday. IDs, work types, days, caps, thresholds and the IANA zone are validated;
unknown template fields and work types are errors. Every registered work type needs a
scheduled window. A missing spring-forward boundary omits that occurrence;
a repeated fall-back boundary uses its first occurrence. No overlapping starts
are invented at a clock change.

The planner writes prospective rows to
`~/assistant/queue/scheduled.json`, an object with a `rows` array. Each row
uses the existing queue schema plus a required `workType` and optional `gpu`
and `resource`:

```json
{
  "rows": [
    {
      "id":"render-lighting", "workType":"design", "gpu":true, "class":"render", "resource":"heavy-local",
      "budget":5, "minutes":180, "lock":null,
      "cwd":"/home/you/projects/scene/work",
      "brief":"The complete brief for this row.",
      "agent":{"kind":"claude", "pool":"claude"}
    }
  ]
}
```

`workType` is a project/activity chosen for the schedule. It is separate from
`workKind` (model routing), `class` (runner routing), `resource` (local exclusion), and the existing task/sprint
kind registry. The planner may supply mixed types; the scheduler fills a run's
queue exclusively from its allowed types. It re-reads the planner file every
second, merging by stable row ID. Once loaded into a run, a row's brief and route
are frozen. Removing it from the planner file does not cancel it. Use a new ID
for new work; reusing a completed ID does not launch it again.

A malformed planner row, unknown work type, invalid working directory, or duplicate
ID is rejected independently. Valid rows and previously accepted work keep running.
So is a row whose planned minutes (`planMinutes`, or `minutes` without one) are not
shorter than its longest matching window, because no window could finish it.
The rejection is recorded in `state.json`, the status history, and the page's
"Planner needs attention" section. Each distinct row/reason sends one alert;
delivery failures retry every minute, including after a controller restart.
Fixing the planner row admits it on the next tick without restarting the scheduler.
A `positronic.config.json` that cannot be read holds every start and sends one alert;
starts resume on the next tick after it reads again.
A missing or malformed whole file is reported the same way and preserves accepted work.

A row starts only if its planned minutes end by the window's cutoff. One that does
not fit waits as `past-the-deadline`, holds back no other row, and goes to the next
matching window long enough for it.

Unstarted rows remain in the durable scheduler state, even if a planner omits
them later. At each cutoff their next matching occurrence is recorded on the
status page. In the example, unstarted design work waits for the following Monday;
it cannot enter the Code run. Running rows continue under their original run's
supervision, and consume seats in the successor. At the cutoff the scheduler asks
each of them to wrap up. A row still running 30 minutes later is abandoned and named
in that run's recap. The old run stays open until that recap is written. Preconditions, spend-pool
admission, model-family limits, row locks and working-directory exclusion still
apply. An unavailable budget reading holds until the run cutoff; it is not
treated as a free budget. Existing spend readers remain configured in
`positronic.config.json`.

Add `weekly` to an enabled lane in the instance's **Positronic** config:

```json
{"name":"daily", "at":"09:00", "until":"17:00", "on":true,
 "weekly":{"template":"/home/you/assistant/schedule/weekly.json",
           "queue":"/home/you/assistant/queue/scheduled.json"}}
```

Keep the existing instance fields, task roots and spend-pool definitions.
The schedule policy owns concurrency for this controller; a lane's own
`concurrency` and `poolCaps` apply only to runs of a lane without `weekly`. `agy` is
both a task harness and a pool: rows name `kind: "agy"`, pin an exact model from
`pools.agy.models`, and use the agy pool's concurrency for seat admission.

From the installed CLI:

```sh
positronic schedule check ~/assistant/schedule/weekly.json
positronic queue check ~/assistant/queue/scheduled.json
positronic schedule run --folder ~/assistant --lane daily
```

The foreground command is the real entry point. It polls on the wall clock every
second, writes a separate append-only daemon log for each titled run, and claims
the machine's weekly scheduler so two copies cannot each grant five seats.

The controller holds the instance as `weekly-<lane>` (for example, `weekly-daily`)
even between windows. A plain lane cannot start while the controller is running,
and the controller cannot start while a plain lane is running. A refusal identifies
the holder by run and lane when its live record is available, and by PID
otherwise. The log at `$XDG_STATE_HOME/positronic/<instance>/refused.jsonl`
keeps the latest 500 recorded refusals. Titled runs share the
controller's claim, so work from an earlier window can finish alongside the
next window. A new start can reclaim the instance after the controller dies.

SIGTERM/SIGINT releases its claims and leaves agents running; restarting replays
their original logs and continues supervision. Starts recorded before a crash
are not repeated. An unexpected launch failure stops the window for attention.
As with the existing daemon, a process crash between creating a terminal and
recording `task.started` may leave an unrecorded pane; inspect it before retrying.

When explicitly ready to enable background operation, `positronic schedule
--folder ~/assistant` installs the Linux user service/timer. A weekly lane's
service runs the same command persistently with `Restart=on-failure`; its daily
timer starts it at `at`, and subsequent windows are handled inside the service.
Weekly lanes do not need a run pane to fill queues. Disabling
the lane stops its running service and removes its timer. Agents it had started keep
running. `positronic schedule run` on the disabled lane then watches those runs, starts
nothing, and ends with the last of them; with none left open it refuses the lane. Template edits are validated and take effect
after restarting the controller; active windows and loaded rows retain their
recorded definitions.

Open `$XDG_STATE_HOME/positronic/<instance>/schedule/daily/status.html` (default
`~/.local/state/positronic/<instance>/schedule/daily/status.html`). It shows titles,
windows, running/pending rows, waits and their deadlines, GPU skips, rollover
destinations, offload, pane preservation and alert delivery. It refreshes every
30 seconds. `state.json` beside it is the durable scheduler ledger; do not delete
it while owed work remains. `positronic status` still reads the daemon run log
and its existing read-model contract.

## Policy in one place

The template's optional `caps` defaults to
`{"total":5,"pools":{"claude":2,"codex":2,"agy":1}}`. These are the sole
scheduler defaults, defined in `scheduler-policy.ts`. Caps cover all live rows owned by this controller,
including prior windows still draining. Independently hand-started agents are
outside its accounting; external GPU usage is checked by the device probe.
One GPU row at a time is mandatory even with a concurrency exception.

Declare `"resource":"heavy-local"` on **every row that needs most of the
machine**, such as a game-engine build, a GPU render or a kernel compile. All rows declaring this resource share one exclusive
slot, independent of pool, work type, GPU flag, working directory and caps
exceptions. For example, an engine build with `gpu:false` still excludes
a GPU render or a CPU-only kernel compile. Ordinary rows may use the
remaining seats. The slot stays reserved until the row finishes, including
after a title cutoff or controller restart. The status history shows
`resource-busy:heavy-local` waits bounded by that run's cutoff; unstarted work
rolls over normally. `class` remains the key into `taskAgents.byClass`, so
`"class":"render","resource":"heavy-local"` preserves render's runner chain.
Only `heavy-local` is currently accepted as a resource; unknown values are
rejected. The resource is durable scheduler metadata, separate from the daemon's
routing task, like `gpu`.
Neither brief text nor independently opened Windows applications assigns it.

A run or row can carry an explicit exception, for example
`"capsException":{"reason":"approved extra Codex seat","pools":{"codex":3}}`.
Unspecified values retain the template defaults; a row wins over a run. There
is no inferred exception based on a brief's prose.

The template's optional `gates` object overrides individual numbers below. GB
means decimal gigabytes; pane RSS uses MB. Default values live only in the
shared policy schema:

| Key | Default | Behavior |
| --- | ---: | --- |
| `gpuWaitMs` | 1800000 | Hold the queue head for 30 minutes, then skip a busy GPU row and try fitting rows. Reconsider it if the GPU later becomes free; roll it at the cutoff. |
| `gpuMemoryBusyMB` / `gpuUtilizationPct` | 1024 / 10 | Either nvidia-smi reading at the threshold means busy. NVIDIA reports memory in MiB: 1024 is 1 GiB, matching the reference probe's memory threshold. A JSON probe returning `{"held":true/false}` is also accepted. Probe failure never means free. |
| `memoryFreeGB` | 2 | Hold all new starts while below this. Running work continues. |
| `windowsMemoryFreeGB` | 1.5 | On WSL, also hold starts below this much Windows free physical RAM, independently of WSL's `MemAvailable`. |
| `windowsMemoryCacheMs` | 60000 | Cache a successful Windows sample for 60 seconds across ticks, row volumes and run hand-offs. At expiry, refresh in the background and hold starts until a fresh sample arrives. |
| `windowsMemoryTimeoutMs` | 5000 | Timeout for the background PowerShell process; only one query may be in flight. |
| `memoryIdleWaitMs` | 600000 | With no agent running, ten continuous low-memory minutes in either OS stop the window and send an alert. A running agent's finish starts this idle clock; recovery of both OS readings clears it. |
| `diskFreeGB` | 40 | Stop the window immediately, invoke configured offload once, and re-read space. Alert if still low, unreadable, or offload failed. Never auto-restart that window. Work still running after its window is checked too, between windows and in the next one; each later window has its own offload and alert. |
| `offloadTimeoutMs` | 300000 | Maximum offload command duration. |
| `loadHigh` / `loadHighMs` | 8 / 600000 | Ten continuous minutes at/above this one-minute load average hold new starts. Tune the threshold for your CPU. |
| `swapWindowMs` | 10000 | Measure the combined `pswpin`/`pswpout` page rate from `/proc/vmstat` over this sampling window. Warm up for one window before starting work. Must be shorter than `readingWaitMs`. |
| `swapPagesPerSecond` | 0 | Activity above this rate holds new starts. Resident swap left after a spike has no effect. A quiet subsequent sampling window clears the swap hold. |
| `pressureRecheckMs` | 60000 | A swap/load hold has this recheck deadline, clipped to the run cutoff. Re-evaluate without stopping or killing running work. Persistent pressure can hold starts through the remaining window; normal schedule hand-off still occurs at its cutoff. |
| `readingWaitMs` | 60000 | An unreadable device probe holds for one minute, then stops and alerts. |
| `idlePaneMemoryCapGB` | 3 | Hourly backstop closes oldest finished, idle, clean panes above the aggregate cap. |
| `paneMaxAgeMs` | 43200000 | Hourly backstop also reconsiders finished panes older than 12 hours. |

On WSL, the controller detects the Microsoft kernel or WSL interop environment
and runs this command (its output is KiB):

```sh
powershell.exe -NoProfile -Command '(Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory'
```

The template's `windowsMemoryExecutable` must be an absolute path. It defaults
to `/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe`, so a
systemd service does not need `/mnt/c` on PATH. Set it for a different Windows
mount or PowerShell installation. If that path is missing, not a directory,
or not executable, the probe falls back to `powershell.exe` on the service's
PATH. A timed-out or failed query does not try a second executable. Non-WSL
Linux does not run this probe. The tick never awaits it: an initial, expired,
failed or malformed sample holds starts as `windows-memory-unavailable`,
bounded by `readingWaitMs` and the run cutoff. Failed calls retry on subsequent
ticks, without caching failures or starting parallel queries. A fresh Windows
sample below the floor holds as `windows-memory-await-agent-finish` or
`windows-memory-low-no-agents`, with the same running/idle rules as WSL RAM.
A reading below the floor holds even if WSL has free memory. A shortage beginning just after a successful query
can take up to the configured cache interval plus probe latency to observe.

Pressure holds are re-evaluated at their deadlines and never stop a run early.
Swap recovery is bounded by the next quiet sampling window; historical swap
occupancy cannot hold the queue indefinitely. Persistent high load continues
holding until it clears or the scheduled window ends. Other waits end at their
deadline or the window cutoff. Sustained health is sampled
each tick even when the queue is empty or all seats are occupied. Shortages are checked
again before every launch, including after a potentially slow budget reader. Alert
delivery failures remain on the status page and retry every minute. Stopping
never kills running work. Disk offload has a bounded command; no files are moved
by the scheduler itself.

Adjacent windows carry the load observation/hold forward, so a title hand-off
cannot grant a fresh ten-minute allowance during ongoing pressure. GPU row wait
timers still belong to each run. A current healthy sample clears the pressure hold.

At a window's end, only its recorded, finished panes are candidates for closure.
An idle/done agent and a clean `git status --porcelain --untracked-files=normal`
are both required. Unknown, blocked, working, unreadable and dirty panes stay
open and are reported. The scheduler keeps an hourly age/memory backstop for
its recorded panes, and never closes a pane it did not open.
