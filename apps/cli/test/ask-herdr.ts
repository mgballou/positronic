/** An idle Codex chat with a dim suggestion. Only prompts enter the delivery log. */
export const askHerdr = `#!/bin/sh
case "$4" in
  get) echo '{"result":{"agent":{"agent":"codex","agent_status":"idle"}}}' ;;
  read) printf '› \\033[2mAsk anything\\033[0m\\n' ;;
  prompt) printf '%s\\0' "$@" >> "$HERDR_LOG" ;;
  *) exit 1 ;;
esac
`
