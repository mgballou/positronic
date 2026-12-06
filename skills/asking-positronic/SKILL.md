---
name: asking-positronic
description: Ask an installed Positronic instance about requirements, decisions or scope.
---

Read the chosen instance's positronic.config.json and CAPABILITIES.md. The
config gives its name, folder and Herdr session. If no instance was selected,
ask which instance to address. Send a concise, self-contained question with
`herdr --session '<session>' agent prompt '<name>' '<question>' --wait --timeout 60000`.
Quote each argument, read the reply with `herdr --session '<session>' agent read
'<name>' --source recent-unwrapped --lines 80`, and report any unavailable or
blocked pane. A timeout does not establish that delivery failed.
