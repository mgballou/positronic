# Ordered handoff chains

The chain starts the next handoff itself. A chain is persisted under the instance state directory at `work/handoff-chains/`. Its handoff records remain in `work/handoffs/`.

Write a JSON file with an ordered `steps` array. Each step needs a repository and an ask. `harness`, `lane`, `model`, and `stops` are optional.

```json
{
  "steps": [
    { "repo": "/work/positronic", "ask": "Prepare the lane migration review brief and record its path in the result", "harness": "codex" },
    { "repo": "/work/positronic", "ask": "Review the lane migration brief and report the cutover blockers to the desk", "harness": "codex" }
  ]
}
```

Start the chain through the CLI:

```sh
positronic handoff chain start --file ./handoff-chain.json --folder /work/instances/desk
```

Each step has a fixed handoff ID saved in the chain record. When a step finishes, Positronic records its outcome, next instruction, and produced items, then starts the next handoff with the preceding result in its ask. Intermediate done reports do not reach the chat. The final done is the only success report sent to the chat.

Use `positronic handoff chain status <chain-id> --folder /work/instance` to inspect progress. A stop or failed start is reported to the chat and pauses the chain. Answer a named stop with the existing `positronic handoff resume <handoff-id> --reply ...` command. Retry a failed step start with `positronic handoff chain resume <chain-id> --folder /work/instance`. The same command recovers a step whose result was saved before an interrupted advance. Finishing a step twice does not start another copy.

The chain record is atomic and schema-checked. Each chain has its own lock, shared by CLI processes. A start failure leaves the step ID and error in the paused record, so resume can retry against the same handoff ID. If the chat pane was unavailable before delivery, `chain resume` can send the pending report once the pane is back.

If the CLI exits during a launch, `chain resume` pauses at `start-unconfirmed` and preserves the worktree. Check the named Herdr session for the step's ask. If the ask arrived and the session still exists, run `positronic handoff chain resume <chain-id> --confirm-start --folder /work/instances/desk` to continue using that session. If the session is absent, run `positronic handoff retry <handoff-id> --folder /work/instances/desk` to launch against the preserved worktree.

If a send was interrupted, status shows `final-report-unconfirmed`. Herdr submits prompts without a delivery key, so Positronic saves the attempt before submitting and waits for an operator to check the chat for the chain ID. If the prompt is absent, run `positronic handoff chain resume <chain-id> --retry-report --folder /work/instances/desk`. The completed outcome stays available in the chain record.

The CLI tests run against temporary repositories with scratch state and a stub Herdr executable. They exercise a two-step chain, overlapping recovery processes, and interruptions after the step ask or final report reached the stub. Authenticated Codex and the production instance need a separate run.
