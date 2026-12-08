---
name: asking-positronic
description: Ask an installed Positronic instance about requirements, decisions or scope.
---

Read the chosen instance's positronic.config.json and CAPABILITIES.md. The
config gives its name and folder. If no instance was selected, ask which
instance to address.

An installed instance has its own `asking-<instance>` skill: use that one. It
carries the instance's declared route. Without it, when the config declares
`askRoute`, run that command with your pane id, the reason and the message in
its `{sender}`, `{kind}` and `{text}` slots. Otherwise run:

```sh
positronic contact --folder '<instance folder>' --kind needs-info --from "$HERDR_PANE_ID" --text='<question>'
```

The reason is `needs-info`, `blocked` or `done`. Send no progress notes, and
never type into the instance's chat yourself.
