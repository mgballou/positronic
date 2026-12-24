# A second agent host

Positronic can start a queue row's agent on another Linux or macOS machine over
SSH, as well as on the machine that runs the daemon. It reads each machine's free
memory before a start and picks one with room. Work moves between the machines
through `git push` and `git pull` only.

## Add a host

1. Set the host up. For macOS, follow [Set up a macOS host](#set-up-a-macos-host).
2. Add `hosts` to `positronic.config.json`: one entry for this machine and one
   for each other host.
3. Run `positronic doctor --folder <instance folder>` and clear each red line.

```json
"hosts": [
  {
    "name": "here",
    "reach": { "kind": "local" },
    "os": "linux",
    "reserveMiB": 2048,
    "agentNeedMiB": 1500,
    "maxAgents": 4
  },
  {
    "name": "second",
    "reach": { "kind": "ssh", "address": "<host-address>", "user": "<mac-user>" },
    "os": "macos",
    "workRoot": "/path/to/work",
    "claudeConfigDir": "~/.config/positronic/hosts/second/claude",
    "codexHome": "~/.config/positronic/hosts/second/codex",
    "reserveMiB": 4096,
    "agentNeedMiB": 1500,
    "maxAgents": 3,
    "graceMinutes": 15
  }
]
```

With no `hosts`, every agent starts on this machine and nothing else changes.

## Keys

| Key | Meaning |
| --- | --- |
| `name` | A short lowercase name. Rows and `status` use it. |
| `reach` | `{ "kind": "local" }` for this machine, which must appear exactly once, or `{ "kind": "ssh", "address": ..., "user": ... }`. |
| `os` | `linux` or `macos`. |
| `workRoot` | SSH hosts only. The folder for checkouts and sentinels, absolute or under `~/`. |
| `claudeConfigDir`, `codexHome` | SSH hosts only. The agents' own `CLAUDE_CONFIG_DIR` and `CODEX_HOME`. Setup, `doctor`, and launch resolve the folders on the host and refuse destinations inside either default config folder. |
| `reserveMiB` | Memory to leave free for the person using the machine. |
| `agentNeedMiB` | The memory one agent is assumed to take. |
| `maxAgents` | The most agents this instance runs there at once. |
| `graceMinutes` | SSH hosts. How long a host may stay silent before its agents count as lost. 15 when absent. |

## Where a row starts

A host can take a row when its free memory minus `agentNeedMiB` is at least
`reserveMiB`, it answers, and it runs fewer than `maxAgents`. A new agent's
`agentNeedMiB` is held back for two minutes after the pane opens.
While a remote start is pending, its slot and memory stay reserved for up to
ten minutes, including the five-minute clone timeout. If the start reply was
lost, the slot stays occupied while the host reports the agent or cannot answer.
The row goes to the host with the most memory left after the start. This machine
wins a tie.

On Linux the figure is `MemAvailable`. On macOS it is the lower of what `vm_stat`
and `memory_pressure` report, and a host whose memory pressure is warn or
critical takes no new agent.

To pin a row, name the host on it:

```json
{ "name": "fix-readme", "host": "second", "brief": "...", "cwd": "/path/to/checkout", "budget_minutes": 30 }
```

A pinned row waits for its host and never moves. A row that no host can take is
held with a reason that starts `host-wait`, and starts when one can. Placement
never changes a row's runner: the hold lifts when a host can take the runner the
row would start with then, which may be a fallback from its chain.

## What a row needs to run on another host

- Its agent is Claude Code or Codex.
- Its folder is a git checkout on a branch, with an `origin` that the other
  machine can reach by URL.
- No tracked file has an uncommitted change, and the branch has no commit that
  `origin` lacks. Untracked files stay behind.
- The complete starting prompt is checked for paths under the local home,
  instance configuration and state folders outside the checkout, and for paths
  starting with `~/`. A brief file named by the row is fine because its text is
  sent.
- Rows with a `stateFile` and all continuations stay local. The daemon watches
  saved progress on this machine. Even a pushed file can change after checkout.
  A row pinned to SSH stays on `host-wait` with that reason. Remove the pin or
  pin the row to the local host to run it here.
- Its agent uses no `envFile` or `settings` file, no `env` value that is a path,
  and no pool `settings` file.

A row that fails one of these starts on this machine, or waits if it is pinned
elsewhere. This machine's trust checks for the row's folder still apply.

The remote agent works in `<workRoot>/checkouts/<repository>/<row>`. Its first
prompt tells it to push its branch, and where to write its sentinel. The daemon
reads that file over SSH, fetches the branch, fast-forwards your checkout if it is
clean, and treats the sentinel as it does a local one. Stopping a row closes its
pane and leaves the checkout and the pushed branch.

`positronic handoff` always starts on this machine.

## When a host stops answering

A sleeping machine or a dropped network says nothing about the agent, so the row
stays running: no nudge, no abandon. After `graceMinutes` the agent counts as
lost and the row ends as a dead local agent's would. What it pushed stays on the
branch and its checkout stays on the host. Positronic closes the lost pane when
the host answers again. That pane keeps its slot until cleanup succeeds, even
if the row has already restarted on another host.

## Read status

`positronic status --folder <instance folder>` adds a line for each host, with its
last memory reading and why it last refused a start, and a line for each agent:

```text
host here (local, linux): 2900 MiB free at 2026-01-05T10:00:00.000Z; refused: not enough free memory
host second (ssh, macos): 8192 MiB free at 2026-01-05T10:00:00.000Z
agent fix-readme on second
```

`status --json` and `status --follow` do not include these lines.

`positronic doctor` checks each SSH host: that it answers, its OS, `git`, `node`,
pane control, the work root, both config folders and each agent's sign-in. It
prints no file contents.

## Set up a macOS host

Steps marked **by hand** need a person.

1. **By hand.** Turn on Remote Login for the user the agents will run as: System
   Settings, General, Sharing, Remote Login. Tailscale SSH also works where your
   Tailscale install offers it.
2. **By hand.** Let this machine sign in with its key. Print the public key here,
   then add it on the Mac:

   ```sh
   cat ~/.ssh/<key-name>.pub
   ```

   ```sh
   mkdir -p ~/.ssh && chmod 700 ~/.ssh
   printf '%s\n' '<public-key>' >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys
   ```

3. **By hand.** From this machine, connect once and accept the host key:
   `ssh <mac-user>@<host-address> true`. The daemon never answers a prompt, so
   `ssh -o BatchMode=yes <mac-user>@<host-address> true` must also succeed from
   the account and environment the daemon runs in.
4. Copy [`scripts/host-setup-macos.sh`](../scripts/host-setup-macos.sh) to the Mac
   and run it with the same three folders as the config:

   ```sh
   sh host-setup-macos.sh /path/to/work \
     ~/.config/positronic/hosts/second/claude \
     ~/.config/positronic/hosts/second/codex
   ```

   It creates those folders, checks the tools and prints what is missing. It signs
   in to nothing.
5. **By hand.** Install what the script reports missing: `git`, Node, `herdr` or
   `tmux`, and Claude Code or Codex.
6. **By hand.** Give the agents' config folder its own sign-in:

   ```sh
   CLAUDE_CONFIG_DIR=~/.config/positronic/hosts/second/claude claude
   ```

   For Codex rows, run
   `CODEX_HOME=~/.config/positronic/hosts/second/codex codex login`.
7. **By hand.** Check that `git` on the Mac can clone and push your repositories
   without a prompt, and has `user.name` and `user.email` set.
8. **By hand.** In a terminal on the Mac itself, not over SSH, start pane control
   so agents can read the sign-in from the login keychain. With herdr, run
   `herdr --session <session> server`, where `<session>` is `session` in your
   config. Without a herdr server, Positronic uses tmux; start it there with
   `tmux new-session -d -s keep`.
9. Run `positronic doctor` on this machine.
