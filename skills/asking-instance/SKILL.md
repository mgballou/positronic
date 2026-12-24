---
name: asking-@NAME@
description: One route for a message to @NAME@. Use when you need information @NAME@ holds before you search for it, when you are blocked and cannot go on without it, or when a handoff is fully done. A queue row writes its sentinel instead.
---

Read @FOLDER@/CAPABILITIES.md for the instance's current abilities and scope.

## When to send

One message, for one of three reasons:

- `needs-info`: you need something @NAME@ already knows, before you search or
  investigate. Ask one concise, self-contained question and wait for the answer.
- `blocked`: you cannot go on without action from @NAME@.
- `done`: the handoff is fully complete. Send one final report.

Send no progress notes, retry updates or questions that the repository or its
documentation answers. A queue row never reports `done`: it writes its
sentinel, and that is its report.

## Send it

Set `KIND` to the reason and put your message between the two markers, so no
quote or `$` in it reaches the shell:

```bash
@SEND@
```

@DELIVERY@

Never type into the chat yourself: a line typed there reads as if the person
wrote it.

## The answer

It arrives in your own pane. If none comes, go on without it and say in your
report that you asked and what you assumed. To see whether the chat is running,
use `herdr --session @SESSION@ agent get @NAME@`; start nothing in that session.
