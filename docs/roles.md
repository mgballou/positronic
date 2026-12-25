# Roles

`positronic init` and `positronic upgrade --apply` install a `roles-<instance>`
skill in each harness's skill folder, beside `asking-<instance>`. It is the
instance's contract: which agent does what, and who asks whom.

| Role | Owns |
| --- | --- |
| Desk, the chat agent | decides, and talks to the person |
| Planner | fills a lane queue against the usage pools and the backlog |
| Runner | run state only: stop, restart, caps, set a row aside, open a gate |
| Builder | writes code, never run state |
| Reviewer | reviews and merges |
| Desk subagent | answers a read with one conclusion |

## Asking for work

- To change a run, tell the chat agent. It sends the change to the runner.
- To fill a queue, tell the chat agent. It starts a planner. The runner refuses
  a planning job from anyone and says where it goes.
- When a run on a refilling lane has nothing left to start, the runner asks the
  chat agent for a planner. It adds no rows itself.
- When one pool sits idle while rows wait on full ones, the daemon asks a helper
  about it. For that ask the helper is the planner.

An agent sends the chat agent a message through the `asking-<instance>` skill;
see [Asking an instance](asking.md).

## Where each agent reads its role

| Agent | When it is told |
| --- | --- |
| Chat agent | its first prompt, and `AGENTS.md` in the instance folder |
| Runner | the prompt that starts a lane's run, and `AGENTS.md` in the instance folder |
| Queue row agent | the opening of its prompt |
| Handoff agent | the end of its first prompt, after the ask |
| Planner | as the row or handoff that started it; the desk's ask also names the skill |
| Desk subagent | the chat agent's own instructions |
| Helper | `AGENTS.md` in the instance folder; a helper that plans is also told by its prompt |

An instance installed before this page keeps its own `AGENTS.md`.
[Upgrade it](asking.md#installing-the-skill-again) without `--apply` to see the difference; copy the
`Roles` and `Controlling a run` text you want.

## Changing the skill

Edit `roles-<instance>/SKILL.md` as you like. Install and upgrade refresh an
untouched copy, leave a changed or hand-written one as it is, and print
`Kept your changed role contract: <path>`. Each skill folder holds its own
copy. Delete a changed copy and
[install the skills again](asking.md#installing-the-skill-again) to get the shipped one back.

The short role text that opens each prompt comes with the engine, so an edit to
the skill does not change it.
