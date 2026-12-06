# Explicit legacy path mapping for WSL2 adoption

Positronic runs on Linux, including WSL2. That support does not infer how a
machine's old Windows, macOS or Linux paths correspond to paths inside WSL2.
For an adoption that needs those roots, provide an explicit map to the real
`init --adopt` preflight:

```sh
positronic init --adopt <instance-folder> --backup <backup-folder> --path-map <path-map.json> --dry-run
positronic init --adopt <instance-folder> --backup <backup-folder> --path-map <path-map.json>
positronic doctor --folder <instance-folder>
positronic start --folder <instance-folder>
```

The JSON file has this shape. The roots below are synthetic examples:

```json
{
  "roots": [
    { "from": "C:\\Legacy\\Agent", "to": "/mnt/c/legacy/agent" },
    { "from": "/Users/fixture/agent", "to": "/mnt/c/legacy/mac-agent" },
    { "from": "/home/fixture/agent", "to": "/mnt/c/legacy/wsl-agent" }
  ],
  "exclude": []
}
```

Each source root must be absolute. Windows source roots match without regard to
letter case and accept either slash style. Roots may not overlap. Each target
must be an absolute Linux path.

Every absolute path field in the legacy config either reaches the generated
config or must be named in `exclude` by its field path. These fields reach it:

| Legacy field | Generated config |
| --- | --- |
| `agent.repo`, `channel.repo` | `scope.repos` |
| `recall.memex.root` | `scope.recall` |
| `taskAgents.default.envFile`, `taskAgents.default.settings` | the same fields in `taskAgents.default` |

The generated config has no place for any other path field, such as
`recall.memex.claude`, `recall.memex.modelCache`, `workspaceLock.dir`,
`tuning.transcriptRoot`, `helper.runner.envFile`, `agent.env.*`, `sources[].path`
or a `taskAgents.byClass` entry. Adoption refuses a map that does not exclude
each such field that holds an absolute path. An excluded field stays in the
original `assistant.config.json` and appears in the preflight's unmapped list.
A relative path with no destination is not translated and also stays unmapped.

Adoption also refuses, before it changes anything, an exclusion that names no
configured path field, a source root no field uses, a path no root matches, a
relative value in any field with a destination (`agent.repo`, `channel.repo`,
`recall.memex.root`, `taskAgents.default.*`), and a map supplied for an instance that
already has `positronic.config.json` (the map would have nothing to apply to).

The preflight reports path field names and mapped destinations; it never prints
the old path values. A legacy config has no vault root field, so the new config
keeps the instance-local `scope.vault` default.

The fixture check uses synthetic Windows, macOS and WSL2 roots through the
actual adoption CLI and checks the generated config with the actual doctor. It
starts the chat runner through a fake Herdr executable, and it reads the
generated config the way the daemon does to confirm that a task's chosen agent
carries the mapped `envFile`. It does not prove a task pane sources that file:
no code sources an `envFile` at task start yet. It proves that fixture only. It
does not inspect a person's configuration, perform production instance adoption,
prove an authenticated harness login, or enable a live schedule. After adoption,
a person reviews the preflight's mapped fields, then runs doctor and start with
the generated instance folder as shown above.
