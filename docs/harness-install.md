# Harness install boundaries

Ordinary panes use each harness's normal home, so they use the account already
signed in there. The `roots` entries remain in the instance config for existing
config compatibility and metadata such as capabilities; they do not redirect
ordinary pane settings or statusline files. A second account can use an
integration with an explicit `configRoots` entry for its own harness root.

Codex exposes `projects.<path>.trust_level`, which the installer records while
preserving other settings ([configuration reference](https://learn.chatgpt.com/docs/config-file/config-reference)).
Claude keeps trust in managed per-project state; init prints the one interactive
step rather than editing that state ([settings](https://code.claude.com/docs/en/settings)).
Cursor's `--trust` applies only to headless mode, so its interactive chat also
requires that step ([parameters](https://cursor.com/docs/cli/reference/parameters)).
Copilot manages trusted folders internally, so init prints its interactive step
([configuration](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-config-dir-reference)).
Pi and OpenCode do not have a separate folder-trust registration in this adapter.
`agent start` must still report readiness; a blocked harness is a refused install.
Timers remain held until the run pane answers.

Agent Plugins uses root `plugin.json` with the portable schema; the Claude
output uses `.claude-plugin/plugin.json`. Both carry the same generic asking
skill, without unresolved instance placeholders
([plugin packaging](https://developers.openai.com/plugins/build/plugins)).

The machine config is `$XDG_STATE_HOME/positronic/machine/machine.json` (or
`~/.local/state/positronic/machine/machine.json` when `XDG_STATE_HOME` is unset
or relative). `skipSkillFolders` lists absolute
skills-folder paths to leave alone; `claudeRoots` lists additional absolute
Claude roots to include. Init also discovers standard, named home and managed
Positronic Claude roots. Reruns retain calibrated seeds, configured roots,
scope and recall settings while applying the five new answers.
