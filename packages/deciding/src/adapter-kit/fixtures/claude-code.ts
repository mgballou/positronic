import type { AdapterFixture } from '../fixtures.js'

/**
 * Claude Code screens and status-line payloads beyond the kit's own, ported
 * verbatim from assistant-core. `expected` is the reading the source test
 * already asserts, in the kit's shape.
 */
export const CLAUDE_CODE_FIXTURES: readonly AdapterFixture[] = [
  {
    harness: 'claude-code',
    version: 'not-recorded',
    sourceFile: 'assistant-core/packages/harness/test/pane-block.test.ts',
    operation: 'readiness',
    input: {
      kind: 'screen',
      text: [
        '⏺ Bash(gh repo create example/sample-app --private)',
        '  ⎿  Permission for this action was denied by the Claude Code auto mode',
        '     classifier. Reason: Blocked by classifier.',
      ].join('\n'),
    },
    expected: { kind: 'refusal' },
  },
  {
    harness: 'claude-code',
    version: 'not-recorded',
    sourceFile: 'assistant-core/packages/harness/test/pane-block.test.ts',
    operation: 'readiness',
    input: {
      kind: 'screen',
      text: [
        '╭─────────────────────────────────────────────────────────╮',
        '│ Do you trust the files in this folder?                  │',
        '│                                                         │',
        '│   /Users/x/projects/example                             │',
        '│                                                         │',
        '│ ❯ 1. Yes, proceed                                       │',
        '│   2. No, exit                                           │',
        '╰─────────────────────────────────────────────────────────╯',
      ].join('\n'),
    },
    expected: { kind: 'choice', options: 2 },
  },
  {
    harness: 'claude-code',
    version: 'not-recorded',
    sourceFile: 'assistant-core/packages/harness/test/pane-block.test.ts',
    operation: 'readiness',
    input: {
      kind: 'screen',
      text: [
        '⏺ AskUserQuestion',
        '',
        '╭─────────────────────────────────────────────────────────────╮',
        '│ Force-pushing the rebased branches is blocked by the        │',
        '│ auto-mode classifier.                                       │',
        '│                                                             │',
        '│ How should I publish them?                                  │',
        '│                                                             │',
        '│ ❯ 1. Push each branch with --force-with-lease (recommended) │',
        '│   2. Open the PRs from the unrebased branches               │',
        '│   3. Stop and leave them for a person                       │',
        '╰─────────────────────────────────────────────────────────────╯',
      ].join('\n'),
    },
    expected: { kind: 'choice', options: 3 },
  },
  {
    harness: 'claude-code',
    version: 'not-recorded',
    sourceFile: 'assistant-core/packages/harness/test/pane-screen.test.ts',
    operation: 'readiness',
    input: {
      kind: 'screen',
      text: [
        '⏺ Done. What changed:',
        '⏺ ',
        '⏺ 1. Added the reader in src/codex.ts',
        '⏺ 2. Wired it into the tick',
        '⏺ 3. Covered both in tests',
        '',
        '╭────────────────────────────────────────╮',
        '│ >                                      │',
        '╰────────────────────────────────────────╯',
        '  ? for shortcuts',
      ].join('\n'),
    },
    // The source reads this as `clear`: a summary, not a question.
    expected: { kind: 'ready' },
  },
  {
    harness: 'claude-code',
    version: '2.1.260',
    sourceFile: 'assistant-core/packages/harness/test/fixtures/statusline/wDT-p1.json',
    operation: 'usage',
    input: {
      kind: 'command-output',
      text: '{"session_id":"bd300da9-9206-2470-b4f2-e39af2c527b8","transcript_path":"/home/dev/.claude/projects/-home-dev-projects-example-app/bd300da9-9206-2470-b4f2-e39af2c527b8.jsonl","cwd":"/home/dev/projects/example-app","scratchpad_dir":"/tmp/claude/-home-dev-projects-example-app/bd300da9-9206-2470-b4f2-e39af2c527b8/scratchpad","prompt_id":"7f3757d1-359b-72c2-425f-8f09fa998e69","effort":{"level":"high"},"session_name":"An example session","model":{"id":"claude-opus-5[1m]","display_name":"Opus 5 (1M context)"},"workspace":{"current_dir":"/home/dev/projects/example-app","project_dir":"/home/dev/projects/example-app","added_dirs":[],"repo":{"host":"github.com","owner":"example","name":"example-app"}},"version":"2.1.260","output_style":{"name":"default"},"cost":{"total_cost_usd":0.7060484999999999,"total_duration_ms":24361631,"total_api_duration_ms":64459,"total_lines_added":0,"total_lines_removed":0},"context_window":{"total_input_tokens":56166,"total_output_tokens":930,"context_window_size":1000000,"current_usage":{"input_tokens":2,"output_tokens":930,"cache_creation_input_tokens":876,"cache_read_input_tokens":55288},"used_percentage":6,"remaining_percentage":94},"exceeds_200k_tokens":false,"prompt_cache":{"warm":false,"caching_observed":true,"ttl":"1h","expires_at":1788530918,"requests":10,"misses":0,"expected_rebuilds":0,"hit_ratio":0.9444214964852241,"cache_write_tokens":29716,"miss_recache_tokens":0,"last_miss_at":null,"last_miss_cause":null,"miss_causes":{},"recache_tokens_if_cold":56166},"fast_mode":false,"thinking":{"enabled":true},"rate_limits":{"seven_day":{"used_percentage":46,"resets_at":1788858000}}}',
    },
    // An idle pane's repaint: `seven_day` alone, so not live and never a reading.
    expected: null,
  },
  {
    harness: 'claude-code',
    version: '2.1.261',
    sourceFile: 'assistant-core/packages/harness/test/fixtures/statusline/wE8-p1.json',
    operation: 'usage',
    input: {
      kind: 'command-output',
      text: '{"session_id":"2f11d975-d208-d636-0fde-298de7360832","transcript_path":"/home/dev/.claude/projects/-home-dev-projects-example-app/2f11d975-d208-d636-0fde-298de7360832.jsonl","cwd":"/home/dev/projects/example-app","scratchpad_dir":"/tmp/claude/-home-dev-projects-example-app/2f11d975-d208-d636-0fde-298de7360832/scratchpad","prompt_id":"884c5729-3085-34d8-c750-c02f13245fd6","effort":{"level":"high"},"session_name":"An example session","model":{"id":"claude-opus-5[1m]","display_name":"Opus 5 (1M context)"},"workspace":{"current_dir":"/home/dev/projects/example-app","project_dir":"/home/dev/projects/example-app","added_dirs":[],"repo":{"host":"github.com","owner":"example","name":"example-app"}},"version":"2.1.261","output_style":{"name":"default"},"cost":{"total_cost_usd":1.949642,"total_duration_ms":338334,"total_api_duration_ms":109529,"total_lines_added":0,"total_lines_removed":0},"context_window":{"total_input_tokens":105208,"total_output_tokens":3,"context_window_size":1000000,"current_usage":{"input_tokens":32,"output_tokens":3,"cache_creation_input_tokens":11032,"cache_read_input_tokens":94144},"used_percentage":11,"remaining_percentage":89},"exceeds_200k_tokens":false,"prompt_cache":{"warm":true,"caching_observed":true,"ttl":"1h","expires_at":1788580406,"requests":10,"misses":0,"expected_rebuilds":0,"hit_ratio":0.9004413434075037,"cache_write_tokens":78731,"miss_recache_tokens":0,"last_miss_at":null,"last_miss_cause":null,"miss_causes":{},"recache_tokens_if_cold":105208},"fast_mode":false,"thinking":{"enabled":true},"rate_limits":{"five_hour":{"used_percentage":13,"resets_at":1788589800},"seven_day":{"used_percentage":6,"resets_at":1788858000}}}',
    },
    // Live, but no usage rules are wired until PR #7 merges; see `NO_USAGE_RULES`.
    expected: null,
  },
]
