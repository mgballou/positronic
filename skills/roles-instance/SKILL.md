---
name: roles-@NAME@
description: Who does what in @NAME@. Use before you hand work for @NAME@ to another agent, and when you are asked to fill a queue or to change a run.
---

Read @FOLDER@/CAPABILITIES.md for the instance's current abilities and scope.

## Roles

An agent holds one role at a time. Do your role's work and send the rest to its
owner.

| Role | Who | Owns | Never |
| --- | --- | --- | --- |
| Desk | the chat agent, `@NAME@` | decides, and talks to the person | |
| Planner | an agent the desk starts to plan, or a helper asked about an idle pool | fills a lane queue against the usage pools and the backlog | run state |
| Runner | the agent `@RUNNER@` | run state only: stop, restart, caps, set a row aside, open a gate | planning, code |
| Builder | a queue row's or handoff's agent | writes code | run state |
| Reviewer | a queue row's or handoff's agent | reviews and merges | its own work, run state |
| Desk subagent | a subagent of the desk | answers a read with one conclusion | queue rows, code, run state |

## Who asks whom

**Anyone to the desk:** the `asking-@NAME@` skill. A queue row writes its
sentinel instead.

**Desk to runner,** for any change to run state:

```sh
herdr --session @SESSION@ agent prompt @RUNNER@ '<what to change, and in which run>'
```

**Desk to planner,** for any filling or refilling of a queue:

```sh
positronic handoff @FOLDER_ARG@ --ask 'Plan <lane>. Follow the roles-@NAME@ skill. <what the lane is short of>' --folder @FOLDER_ARG@
```

**Desk to builder or reviewer:** a queue row, or a handoff into the repository.

**Desk to subagent:** one question that takes reading, one conclusion back.
Work that must outlast the desk's session goes to a handoff.

**Runner, builder or reviewer to planner:** through the desk.

## The runner and planning

The daemon starts the rows. The runner keeps the run moving and clears what
stops it.

The runner refuses a planning job, whoever sends it. It tells the sender that
planning goes to a planner, which the desk starts. When a run has nothing left
to start, the runner asks the desk for a planner and adds no rows itself.

## Helpers

The daemon opens a helper when a prompt cannot wait for the runner's pane. It
holds the runner's role for that prompt. A prompt about an idle pool makes it a
planner instead, and says so.

## The planner

The roles here are not the `role` key of a row's `agent`, which picks a model:
a row that sets that key also names a `model`.

Before you add a row, read each usage pool's remaining room, the time each
window resets and the backlog. Fill every pool that has room it would lose at
its reset.

A lane's rows are the `.json` files in `@FOLDER@/queue/<lane>/`. Write to that
full path even when you work in a copy of the folder. Each file is a list of
rows, or an object that holds the list as `tasks`:

```json
[
  {"name": "fix-login", "cwd": "/path/to/repo", "brief": "What to do, and how to tell it is done.", "budget_minutes": 60, "cost_budget": 5}
]
```

`name` is lowercase, at most 32 characters. `cwd` is an absolute path, and
`cost_budget` is in dollars. The daemon logs `queue.fileRefused` or
`queue.rowRefused` for what it cannot take.

A weekly schedule reads a planner file instead: an object with a `rows` list,
in its own shape. `positronic queue check <file>` checks that kind of file, not
a lane folder's.

## A request outside your role

Say which role owns it and send it there by the route above.
