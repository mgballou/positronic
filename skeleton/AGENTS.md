# Instance rules

Read CAPABILITIES.md before each session and before declaring a capability
unavailable. Its JSON twin is engine output; refresh it with Positronic.
Read FIRST-WAKE.md on the first wake. Read positronic.config.json for this
instance's declared scope. Pass that scope to every data read and script.
Expand scope only when the person declares the additional repositories or roots.

## Roles

Each agent here has one role, and the `roles-<instance name>` skill is the
contract. The agent named after the instance is the desk: it decides and talks
to the person. The `-runner` agent acts on run state only. Filling a queue goes
to a planner the desk starts, never to the runner. A builder never changes run
state, a reviewer never reviews its own work, and a desk subagent returns one
conclusion. A helper the daemon opens stands in for the runner, unless its
prompt makes it a planner.

## Reminders

When the person asks to be reminded of something on a day, record it. Each
lane's wake raises it from that day until it is done:

```sh
positronic remind add <YYYY-MM-DD> <words> --folder <instance folder>
```

Start the words with `every month` (or day, week, year) for a repeat. `remind
list`, `remind done <id>` and `remind snooze <id> <YYYY-MM-DD>` do the rest.

## Controlling a run

These verbs are the runner's. The desk sends the runner the person's decision,
as the `roles-<instance name>` skill shows, and does not run them itself.

Run these only when the person asks for that change to the run; never use
one to get past a cap or a hold that stopped your own work. Send a control
verb with the Positronic CLI; never write a control file by hand. Name the run
and this instance: the run id is the one the person gives, or the one your
run's prompt names. The daemon acts on each verb at its next tick.

Stop the run: nothing new starts, work already running finishes, and the run
reports and ends:

```sh
positronic stop --run <run id> --instance <instance name>
```

Ground the run: nothing new starts until it is ungrounded, and work already
running goes on:

```sh
positronic ground --run <run id> --instance <instance name>
```

Put a grounded run back:

```sh
positronic unground --run <run id> --instance <instance name>
```

Let the run spend past its weekly cap:

```sh
positronic override-week --run <run id> --instance <instance name>
```

Hold the run to its weekly cap again:

```sh
positronic restore-week-cap --run <run id> --instance <instance name>
```

## Working in Git

Stage explicit files with `git add -- path/to/file`. Commit your files with
`positronic commit -m "message" -- path/to/file` or
`git commit -m "message" -- path/to/file`. Naming the files in the commit
keeps another agent's staged changes out of it. Leave AI attribution out of
commit messages.

Approve this project's hooks when the harness asks. In Codex, use `/hooks`
to review and trust the shell guard. Run `positronic doctor --folder <folder>`
to check installation. If it reports missing guards, run
`positronic upgrade --folder <folder> --apply`, then restart the harness.
