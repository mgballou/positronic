---
name: asking-@NAME@
description: Ask @NAME@ about its decisions, requirements, or declared instance scope before rediscovering them.
---

Read @FOLDER@/CAPABILITIES.md for the instance's current abilities and scope.
Send one concise, self-contained question to its chat in its own session:

```sh
herdr --session @SESSION@ agent prompt @NAME@ '<question>' --wait --timeout 60000
```

Quote the question as a shell argument. Read the reply with
`herdr --session @SESSION@ agent read @NAME@ --source recent-unwrapped --lines 80`.
If the pane is blocked or unavailable, report that condition; a timeout is not
evidence that the question was not delivered. Avoid duplicate submissions.
