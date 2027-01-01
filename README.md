<div align="center">

<img src="docs/assets/mark.svg" width="64" alt="" />

<h1>Positronic</h1>

<p><strong>An assistant that works through your queue while you are away.</strong></p>

<p>Positronic runs the coding agents you already pay for on a schedule you set.<br />
In the window you choose it starts each queued task as its own agent, keeps them<br />
within your plan's limits, and leaves a recap in your chat for the morning.</p>

<p>
<a href="https://github.com/mgballou/positronic/actions/workflows/check.yml"><img src="https://github.com/mgballou/positronic/actions/workflows/check.yml/badge.svg" alt="Check" /></a>
<img src="https://img.shields.io/badge/node-24%E2%80%9326-5a4bd1" alt="Node 24 to 26" />
<img src="https://img.shields.io/badge/license-Apache%202.0-5a4bd1" alt="Apache 2.0" />
</p>

</div>

<br />

```mermaid
flowchart LR
    you([You]) <-->|chat| chat[Chat pane]
    chat -->|adds work| queue[(Queue)]
    timer([Lane timer<br/>23:00 to 07:00]) --> daemon[Daemon]
    queue --> daemon
    daemon -->|starts| a1[Task agent<br/>Claude Code]
    daemon -->|starts| a2[Task agent<br/>Codex]
    limits{{Usage limits<br/>and locks}} -.->|gate every start| daemon
    a1 -->|report| recap[Recap]
    a2 -->|report| recap
    recap --> chat
```

A lane at work. The timer opens the window, the daemon starts queued tasks as separate
agents while your plan has room, and the recap lands in your chat.

---

## What it does

|  | | |
| :-: | --- | --- |
| <img src="docs/assets/icon-chat.svg" width="22" alt="" /> | **A chat of your own** | An assistant in its own terminal session, on the agent CLI you choose. It keeps its own folder and Git history, and asks you about your work on its first wake. |
| <img src="docs/assets/icon-lane.svg" width="22" alt="" /> | **Lanes** | Daily windows, such as 23:00 to 07:00, in which it starts queued work by itself. Outside them it starts nothing on its own. Tasks that lock the same repository take turns. |
| <img src="docs/assets/icon-budget.svg" width="22" alt="" /> | **Within your limits** | It reads each plan's usage windows and weekly cap, and starts work only while there is room. Near a cap it stops starting; work already running finishes. |
| <img src="docs/assets/icon-handoff.svg" width="22" alt="" /> | **Handoffs** | Hand one job to an agent in its own Git worktree. Stop it at a review point and resume it with your reply. |
| <img src="docs/assets/icon-instances.svg" width="22" alt="" /> | **Separate instances** | Run several assistants on one machine. Each keeps its own folder, state and session, and they can ask each other questions. |
| <img src="docs/assets/icon-doctor.svg" width="22" alt="" /> | **One health check** | `positronic doctor` prints a line for each part: green, or red with the command that fixes it. |

**Why use it**

- **Your plans sit idle at night.** A lane spends that time on work you queued during the day.
- **You stay in charge.** Nothing starts outside a window you set, and one command from the chat stops new starts.
- **It uses what you have.** Positronic drives the agent CLIs you are already signed in to. It needs no new account or API key.
- **Everything is a file on your disk:** the queue, each run's log, the recap and the instance's own Git history.

---

## What you need

| | Requirement | Why |
| --- | --- | --- |
| **System** | Linux or macOS. On Windows, WSL2 with systemd turned on. | Lanes run as systemd user timers on Linux and as LaunchAgents on macOS. |
| **Node.js** | 24, 25 or 26, with `npx` | Runs the `positronic` command. |
| **Git** | With `user.name` and `user.email` set | Each instance is a Git repository. |
| **herdr** | From [herdr.dev](https://herdr.dev) | The terminal multiplexer the chat and the agents run in. |
| **An agent CLI** | At least one, signed in | Claude Code, Codex, Cursor, GitHub Copilot CLI, pi, OpenCode or Antigravity. Each runs under the account it is already signed in to. |
| **GitHub CLI** | Signed in | Downloads a release. |
| **memex** | Optional | Recall: search across the instance's notes and past work. |

Installing needs no clone, build or pnpm.

---

## Set it up

Hand [SETUP.md](SETUP.md) to your agent and say "set this up for me". Each step there ends with a check.

---

## How a lane runs

1. At the lane's start time a timer runs `positronic schedule run`, which starts the daemon
   for that window.
2. The run pane, an agent of its own, wakes up and looks after the run. It asks for a planner when the queue runs low.
3. The daemon starts each queued task as its own agent, on the CLI and plan the task names,
   while that plan has room.
4. Each task writes a short report when it ends. The daemon closes finished panes that hold
   no unsaved work and leaves the rest open for you.
5. At the lane’s stop time, the daemon starts no new tasks and asks each running agent
   to wrap up. Agents have 30 minutes to finish and write their reports. The daemon
   marks any tasks still running then as abandoned and names them in the recap.
   For lanes with a stop time, a task’s minute estimate only helps plan what fits.

You can steer a run from the chat at any time:

| Command | Effect |
| --- | --- |
| `positronic stop --run <run>` | Nothing new starts. Running work finishes, then the run reports and ends. |
| `positronic ground --run <run>` | Holds new starts until `positronic unground --run <run>`. |
| `positronic status --folder <folder>` | Lists running runs, runs that never ended, handoffs and pools. Add `--follow` to watch for changes. |

### Status for scripts

Use `positronic status --folder <folder> --json --version 3` for an [instance snapshot](packages/deciding/src/read-model-v3.sample.json).
Add `--follow` for one complete [version 3 object](packages/deciding/src/read-model-v3.schema.json) per changed line.
After a failed refresh the last snapshot has `stale: true` until a successful read.

- Version 1 (`--json --version 1`) projects the newest log. With `--follow` it sends a snapshot then patches, the default for `--json --follow`.
- Version 2 (`--json --version 2`, the default for `--json`) adds current pool caps to that log. It supports snapshots only.
- Version 3 lists a run while a live daemon holds it. A run that never ended and that no daemon holds, such as a crash, is in `unended`. Each pool shows a running run's fresh reading if there is one, and otherwise the last one found, from an ended run if need be. When part of a running log cannot be read, `unrecorded` names that run's phase and counts. The most recently updated run comes first. Its lane's pool takes priority among fresh readings. Ties use ID order. Handoffs stay active until done or stopped, including failures awaiting retry.

Times are epoch milliseconds. Run updates use event time and handoffs use file modification time.
Pool settings and harnesses come from current configuration. Window percentages and pacing gaps come from logs.
A matching integration budget supplies cumulative usage and a forecast. The `amount` fields have their own clock when a pool also has a window.
Treat nulls, missing values and JSON pointers in `unrecorded` as unknown. A recorded zero is meaningful.

For a short view, call [`formatStatusLine(snapshot, width, refreshFailed)`](renderers/statusline/format.ts).
Hosts with timers can poll every 60 seconds and pass the last good snapshot with `refreshFailed` on an error.

---

## Commands

| Command | What it does |
| --- | --- |
| `positronic init` | Creates an instance: five questions, then the chat starts. |
| `positronic start` | Starts the chat and run panes again, after a reboot for example. |
| `positronic doctor` | Checks every part and prints the fix for anything red. |
| `positronic lane on <lane>` | Turns a lane's timer on. `lane off` turns it off. |
| `positronic schedule` | Writes the timers of the lanes that are on and loads them. |
| `positronic queue check <file>` | Checks a queue file before a run. |
| `positronic handoff <repo> --ask <text>` | Hands a job to an agent in its own worktree. |
| `positronic ask --to <instance>` | Asks another instance a question. |
| `positronic upgrade` | Moves to a new release and keeps your edits. |

Run `positronic help` to find a command. Try `positronic help status` or
`positronic status --help` for its options and a copyable example. Replace
`./instance` or `$PWD/instance` with the folder containing your `positronic.config.json`.

---

## Docs

- [SETUP.md](SETUP.md): installing, step by step, for you or your agent.
- [Weekly schedules](docs/weekly-schedule.md): split a week into titled runs, each with its own kind of work.
- [Queue check](docs/queue-check.md): check a queue's rows and its depth before a run.
- [A second agent host](docs/second-host.md): start agents on another machine over SSH.
- [Usage readers](docs/pool-reader.md): report a plan's usage with your own command, whatever its limits.
- [Harness accounts](docs/harness-install.md): which account each agent CLI uses, and folder trust.

---

## Developing

```sh
pnpm install   # installs the dependencies and the Git hooks
pnpm check     # typecheck, tests, lint and the name scan
```

`pnpm check` and `git push` read a list of names that must never reach GitHub, from a file
outside the repository. Set `POSITRONIC_NAME_LIST_FILE` to it; [docs/name-scan.md](docs/name-scan.md)
explains the scan. [AGENTS.md](AGENTS.md) is the guide for agents working on the code.

| Folder | Holds |
| --- | --- |
| `apps/cli` | The `positronic` command |
| `apps/daemon` | The daemon that runs a lane |
| `packages/deciding` | The decision core, with no I/O |
| `packages/records`, `store`, `runtime`, `locks` | Record schemas, run logs, file storage and machine-wide locks |
| `skeleton`, `skills` | The files a new instance starts with |

---

## License

Apache 2.0. See [LICENSE](LICENSE).
