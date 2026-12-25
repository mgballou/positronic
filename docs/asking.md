# Asking an instance

Init and upgrade install an
`asking-<instance>` skill in each harness's skill folder. An agent that follows
it sends one message for one of three reasons:

| Kind | When |
| --- | --- |
| `needs-info` | It needs something the instance already knows, before it searches. |
| `blocked` | It cannot go on without action from the instance. |
| `done` | A handoff is fully complete. |

The skill asks for no progress notes. A queue row reports through its sentinel
and never sends `done`. Which agent owns what is in [Roles](roles.md).

## The default: `positronic contact`

With no route declared, the skill runs:

```sh
positronic contact --folder <instance folder> --kind needs-info --from "$HERDR_PANE_ID" --text="$MESSAGE"
```

The command:

1. saves the message under `contact-inbox/` in the instance folder, which Git
   ignores;
2. checks that the chat is idle, looks for an empty input box twice, 1.5 seconds
   apart, and checks the status again just before sending;
3. types one line that names the sender, says an agent sent it and points at
   the saved file: `from <pane> in <session> (an agent, not the person): <kind>. ...`.

It waits up to 90 seconds (`--wait <seconds>` changes that). Exit status 75
means the message is saved but not delivered; the same command finishes the
job. Nothing retries it in the background.

The command can see the input box of Claude, Codex and Antigravity chats. For
other harnesses it saves the message, types nothing and exits 1; declare a
route for those.

## Asking from another instance

From a registered instance that the recipient accepts, run a command like this:

```sh
positronic ask --folder ./sender --to orbit --message 'Which build passed?'
```

The command saves the ask in the sender's log and the recipient's inbox before
it tries to notify the chat. Both `ask` and `reply` use the same checks as
`contact` and wait up to 90 seconds. If the chat stays busy or a draft remains,
the command exits 75 without typing. Retry the same command with the `--id`
printed in the error to finish the saved delivery. A note (`ask --note`)
never goes to the chat.

For Cursor, Copilot, OpenCode and Pi, Positronic cannot check the input box
for a draft. Both `ask` and `reply` save the message and exit 1 immediately
without typing. The recipient can read the saved message in the inbox.

## Declaring your own route

Add `askRoute` to the instance's `positronic.config.json`. It is a list of
arguments, not one shell string:

```json
{
  "askRoute": ["/opt/team/ask", "--from", "{sender}", "--kind", "{kind}", "--text", "{text}"]
}
```

| Slot | Filled with |
| --- | --- |
| `{sender}` | the asking agent's pane id |
| `{kind}` | `needs-info`, `blocked` or `done` |
| `{text}` | the message, as one argument |

All three slots are required. An argument that starts with `~/` is read from
the home folder of whoever runs it; nothing else is expanded. To rewrite the
skill, [install it again](#installing-the-skill-again).
Your command is then responsible for naming the sender and for leaving a
person's draft alone.

## Changing the skill

Edit `asking-<instance>/SKILL.md` as you like. Install and upgrade compare each
copy with the digest of what they wrote (`.shipped-sha256`, beside it). They
refresh an untouched copy, leave a changed or hand-written one as it is, and
print `Kept your changed contact skill: <path>`. Each skill folder holds its
own copy, so a change applies to the folder you made it in. Delete a changed
copy and [install the skill again](#installing-the-skill-again) to get the
shipped one back.

## Installing the skill again

Run `upgrade` from the release the instance is on, named by `runtime` in its
config. A plain `positronic` can be an old link in `~/.local/bin`, and
`upgrade` from there would move the instance to that older release. Set
`INSTANCE_FOLDER` to the instance folder, then run:

```sh
RUNTIME="$(node -p 'JSON.parse(fs.readFileSync(process.argv[1], "utf8")).runtime' "$INSTANCE_FOLDER/positronic.config.json")"
"$RUNTIME" upgrade --folder "$INSTANCE_FOLDER" --apply
```

Without `--apply` it only previews the changes. To move to a newer release, see
[Upgrade or rerun](../SETUP.md#upgrade-or-rerun).
