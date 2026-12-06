# Titled weekly runs on Linux / WSL2

The proposed editable file for this installation is
`~/assistant/schedule/weekly.json`. This PR does not change that repository,
enable its daily timer, start its real agents, or run its offload.

Put this template in that file (expand `~` in command arguments and config paths):

```json
{
  "version": 1,
  "zone": "America/New_York",
  "workTypes": ["unity", "critic", "arcade", "positronic"],
  "gpuProbe": ["nvidia-smi", "--query-gpu=memory.used,utilization.gpu", "--format=csv,noheader,nounits"],
  "windowsMemoryExecutable": "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe",
  "offload": ["python3", "/home/operator/assistant/scripts/offload.py"],
  "runs": [
    {"id":"unity-lab", "title":"Unity lab", "days":[1], "at":"09:00", "until":"13:00", "workTypes":["unity","critic"]},
    {"id":"code", "title":"Code", "days":[1], "at":"13:00", "until":"17:00", "workTypes":["arcade","positronic"]}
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
      "id":"unity-lighting", "workType":"unity", "gpu":true, "class":"render", "resource":"heavy-local",
      "budget":5, "minutes":180, "lock":null,
      "cwd":"/home/operator/projects/game-dev/unity-lab/work",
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
The rejection is recorded in `state.json`, the status history, and the page's
"Planner needs attention" section. Each distinct row/reason sends one alert;
delivery failures retry every minute, including after a controller restart.
Fixing the planner row admits it on the next tick without restarting the scheduler.
A missing or malformed whole file is reported the same way and preserves accepted work.

Unstarted rows remain in the durable scheduler state, even if a planner omits
them later. At each cutoff their next matching occurrence is recorded on the
status page. The example's unstarted Unity work waits for the following Monday;
it cannot enter the Code run. Running rows continue under their original run's
supervision, and consume seats in the successor. Preconditions, spend-pool
admission, model-family limits, row locks and working-directory exclusion still
apply. An unavailable budget reading holds until the run cutoff; it is not
treated as a free budget. Existing spend readers remain configured in
`positronic.config.json`.

Add `weekly` to an enabled lane in the instance's **Positronic** config:

```json
{"name":"daily", "at":"09:00", "until":"17:00", "on":true,
 "weekly":{"template":"/home/operator/assistant/schedule/weekly.json",
           "queue":"/home/operator/assistant/queue/scheduled.json"}}
```

Keep the existing instance fields, task roots and spend-pool definitions.
The schedule policy owns concurrency for this controller; a lane's own
`concurrency` and `poolCaps` (which adopt carries from a legacy lane's
`concurrency` and `pools`) apply only to runs of a lane without `weekly`. `agy` is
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
SIGTERM/SIGINT releases its claims and leaves agents running; restarting replays
their original logs and continues supervision. Starts recorded before a crash
are not repeated. An unexpected launch failure stops the window for attention.
As with the existing daemon, a process crash between creating a terminal and
recording `task.started` may leave an unrecorded pane; inspect it before retrying.

When explicitly ready to enable background operation, `positronic schedule
--folder ~/assistant` installs the Linux user service/timer. A weekly lane's
service runs the same command persistently with `Restart=on-failure`; its daily
timer starts it at `at`, and subsequent windows are handled inside the service.
Weekly lanes do not need the legacy inference run pane to fill queues. Disabling
the lane stops its running service and removes its timer. Template edits are validated and take effect
after restarting the controller; active windows and loaded rows retain their
recorded definitions. None of these activation steps was run against the live
installation for this build.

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
scheduler defaults, defined in `scheduler-policy.ts`; neither the legacy Codex
six nor four participates. Caps cover all live rows owned by this controller,
including prior windows still draining. Independently hand-started agents are
outside its accounting; external GPU usage is checked by the device probe.
One GPU row at a time is mandatory even with a concurrency exception.

Declare `"resource":"heavy-local"` on **every Unity editor/build, Blender GPU,
and kernel-compile row**. All rows declaring this resource share one exclusive
slot, independent of pool, work type, GPU flag, working directory and caps
exceptions. For example, a Unity editor row with `gpu:false` still excludes
a Blender GPU row or a CPU-only kernel compile. Ordinary rows may use the
remaining seats. The slot stays reserved until the row finishes, including
after a title cutoff or controller restart. The status history shows
`resource-busy:heavy-local` waits bounded by that run's cutoff; unstarted work
rolls over normally. `class` remains the key into `taskAgents.byClass`, so
`"class":"render","resource":"heavy-local"` preserves render's runner chain.
Only `heavy-local` is currently accepted as a resource; unknown values are
rejected. The resource is durable scheduler metadata, separate from the daemon's
routing task, like `gpu`. Earlier draft inputs using `class` for the marker
must move it to `resource` and restore their routing class before loading.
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
| `gpuMemoryBusyMB` / `gpuUtilizationPct` | 1024 / 10 | Either nvidia-smi reading at the threshold means busy. NVIDIA reports memory in MiB: 1024 is 1 GiB, matching the reference probe's memory threshold. The measured idle desktop reading `891, 1` (also `891, 4`) is free. A JSON probe returning `{"held":true/false}` is also accepted. Probe failure never means free. |
| `memoryFreeGB` | 2 | Hold all new starts while below this. Running work continues. |
| `windowsMemoryFreeGB` | 1.5 | On WSL, also hold starts below this much Windows free physical RAM, independently of WSL's `MemAvailable`. |
| `windowsMemoryCacheMs` | 60000 | Cache a successful Windows sample for 60 seconds across ticks, row volumes and run hand-offs. At expiry, refresh in the background and hold starts until a fresh sample arrives. |
| `windowsMemoryTimeoutMs` | 5000 | Timeout for the background PowerShell process; only one query may be in flight. |
| `memoryIdleWaitMs` | 600000 | With no agent running, ten continuous low-memory minutes in either OS stop the window and alert the desk. A running agent's finish starts this idle clock; recovery of both OS readings clears it. |
| `diskFreeGB` | 40 | Stop the window immediately, invoke configured offload once, and re-read space. Alert if still low, unreadable, or offload failed. Never auto-restart that window. |
| `offloadTimeoutMs` | 300000 | Maximum offload command duration. |
| `loadHigh` / `loadHighMs` | 8 / 600000 | Ten continuous minutes at/above this one-minute load average hold new starts. Tune the threshold for the PC's CPU. |
| `swapWindowMs` | 10000 | Measure the combined `pswpin`/`pswpout` page rate from `/proc/vmstat` over this sampling window. Warm up for one window before starting work. Must be shorter than `readingWaitMs`. |
| `swapPagesPerSecond` | 0 | Activity above this rate holds new starts. Resident swap left after a spike has no effect. A quiet subsequent sampling window clears the swap hold. |
| `pressureRecheckMs` | 60000 | A swap/load hold has this recheck deadline, clipped to the run cutoff. Re-evaluate without stopping or killing running work. Persistent pressure can hold starts through the remaining window; normal schedule hand-off still occurs at its cutoff. Replaces the draft's `pressureWaitMs` stop policy. |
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
The measured 364 MiB reading (`372736` KiB) is about 0.382 GB and holds even
if WSL has free memory. A shortage beginning just after a successful query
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
its recorded panes; unrelated panes belong to the existing installation's sweep.
No cleanup command or test targets the desk, live scheduler, or another lane.

## Reproducible evidence

`pnpm exec tsx scripts/weekly-fake-day.ts` simulates a day with two titled runs,
mixed types, GPU contention, low memory, and low disk. It executes the real
controller and daemon event logs with a fixed clock and fake adapters/readings;
it is evidence about those parts, not an eight-hour live PC run.

`pnpm exec vitest run apps/cli/test/weekly-entry.test.ts` runs the real CLI,
real JSON input, actual one-second polling and adjacent wall-clock windows.
It uses a scratch HOME/XDG/lock root and a fake terminal executable, reads the
host's memory/disk/load/swap metrics with harmless test thresholds, and runs fake GPU
and PowerShell probes. The fake WSL environment enables the Windows branch;
the real command arguments, a delayed asynchronous result and one cached query
across both windows are checked. It also includes a malformed planner row and checks that it alerts once
while both valid rows launch. It proves actual starts and cutoffs without launching agents. It does
not arm systemd, run a real harness, exercise GPU contention on the GTX, move
files to Drive, or deliver production health alerts. Those live installation
checks remain unrun.

`apps/daemon/test/windows-memory.test.ts` checks exact 60-second expiry, stuck
single-flight queries, malformed/failed probes, retries, clock rollback and
KiB conversion and absolute-path/PATH fallback using injected clocks/effects. Gate/controller tests use the
364 MiB sample to prove host-only holds, recovery, the ten-minute idle bound,
one alert across restart, and preservation of running work. They also prove
the exclusive resource across pools, title hand-off, restart and completion,
while `class` still selects its configured runner. The generated service test
executes a fake PowerShell outside its minimal PATH, then exercises PATH fallback.
The cache-expiry and ten-minute bounds are simulated-time evidence; the PC's
real PowerShell, Windows/Unity memory pressure and concurrent heavy programs
were not exercised.
