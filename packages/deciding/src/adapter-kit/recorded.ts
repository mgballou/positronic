import type { AdapterFixture } from './fixtures.js'

/**
 * Captured from assistant-core tests and statusline output. `expected` records
 * the assertion already made by the source test; no harness is started here.
 *
 * The five readiness sources do not identify their installed harness version:
 * their comments give capture dates, but the captured screens contain no
 * version output. Their version coverage is therefore unknown. The one
 * versioned Claude Code recording below is usage output, not readiness evidence.
 * Recapture readiness with the harness version recorded before claiming
 * version-specific coverage; keep these entries `not-recorded` meanwhile.
 */
export const RECORDED_ADAPTER_FIXTURES: readonly AdapterFixture[] = [
  {
    harness: 'codex',
    version: 'not-recorded',
    sourceFile: 'assistant-core/packages/harness/test/pane-screen.test.ts',
    operation: 'readiness',
    input: {
      kind: 'screen',
      text: [
        '• Working on the brief',
        '■ You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at 5:10 AM.',
        '',
        '› Ask Codex to do anything',
        '',
        '  gpt-6-luna medium · 82% left',
      ].join('\n'),
    },
    expected: { kind: 'usage-limit', retryFace: '5:10 AM' },
  },
  {
    harness: 'codex',
    version: 'not-recorded',
    sourceFile: 'assistant-core/packages/harness/test/pane-screen.test.ts',
    operation: 'readiness',
    input: {
      kind: 'screen',
      text: [
        '  Would you like to run the following command?',
        '',
        '  $ gh pr view 20 --json statusCheckRollup',
        '',
        '› 1. Yes, proceed',
        '  2. No, and tell Codex what to do differently',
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
        '⏺ Bash(rm -rf build/)',
        '',
        '╭─────────────────────────────────────────────────────────╮',
        '│ Bash command                                            │',
        '│                                                         │',
        '│   rm -rf build/                                         │',
        '│   Remove the build directory                            │',
        '│                                                         │',
        '│ Do you want to proceed?                                 │',
        '│ ❯ 1. Yes                                                │',
        '│   2. Yes, and do not ask again for rm commands          │',
        '│   3. No, and tell Claude what to do differently (esc)   │',
        '╰─────────────────────────────────────────────────────────╯',
      ].join('\n'),
    },
    expected: { kind: 'choice', options: 3 },
  },
  {
    harness: 'claude-code',
    version: 'not-recorded',
    sourceFile: 'assistant-core/packages/harness/test/pane-block.test.ts',
    operation: 'readiness',
    input: {
      kind: 'screen',
      text: [
        '⏺ Bash(gh pr merge 49 --squash --delete-branch)',
        '  ⎿  Denied by auto mode classifier ∙ Blocked by classifier ∙ see https://code.claude.com/docs/s/claude-code-auto-mode',
        '',
        '─'.repeat(75),
        '❯ ',
        '─'.repeat(75),
        '    m7 daemon cli harness ┃ Opus 5 🧠 [H] ┃ assistant-core ┃ main',
        '    ██░░░░░░░░ 21% 214k/1000k ┃ cost $23.30',
        '  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents',
      ].join('\n'),
    },
    expected: { kind: 'refusal' },
  },
  {
    harness: 'claude-code',
    version: 'not-recorded',
    sourceFile: 'assistant-core/packages/harness/test/dismiss.test.ts',
    operation: 'readiness',
    input: {
      kind: 'screen',
      text: [
        '/rate-limit-options',
        'What do you want to do?',
        '1. Stop and wait for limit to reset',
        '2. Wait here, then continue automatically at Sep 29 at 5am',
        '3. Upgrade your plan',
      ].join('\n'),
    },
    expected: { kind: 'choice', options: 3 },
  },
  {
    harness: 'claude-code',
    version: '2.1.261',
    sourceFile: 'assistant-core/packages/harness/test/fixtures/statusline/wE5-p1.json',
    operation: 'usage',
    input: {
      kind: 'command-output',
      text: '{"session_id":"82b2e9eb-874c-4384-69a9-d24ed742a82f","transcript_path":"/home/dev/.claude/projects/-home-dev-projects-example-app/82b2e9eb-874c-4384-69a9-d24ed742a82f.jsonl","cwd":"/home/dev/projects/example-app","scratchpad_dir":"/tmp/claude/-home-dev-projects-example-app/82b2e9eb-874c-4384-69a9-d24ed742a82f/scratchpad","prompt_id":"d01d7bdf-3e5d-7564-3dca-b72f4714d133","effort":{"level":"high"},"session_name":"An example session","model":{"id":"claude-opus-5[1m]","display_name":"Opus 5 (1M context)"},"workspace":{"current_dir":"/home/dev/projects/example-app","project_dir":"/home/dev/projects/example-app","added_dirs":[],"repo":{"host":"github.com","owner":"example","name":"example-app"}},"version":"2.1.261","output_style":{"name":"default"},"cost":{"total_cost_usd":0.9081985,"total_duration_ms":61899,"total_api_duration_ms":37850,"total_lines_added":0,"total_lines_removed":0},"context_window":{"total_input_tokens":79565,"total_output_tokens":463,"context_window_size":1000000,"current_usage":{"input_tokens":2,"output_tokens":463,"cache_creation_input_tokens":626,"cache_read_input_tokens":78937},"used_percentage":8,"remaining_percentage":92},"exceeds_200k_tokens":false,"prompt_cache":{"warm":true,"caching_observed":true,"ttl":"1h","expires_at":1788567532,"requests":10,"misses":0,"expected_rebuilds":0,"hit_ratio":0.9226567026005746,"cache_write_tokens":53115,"miss_recache_tokens":0,"last_miss_at":null,"last_miss_cause":null,"miss_causes":{},"recache_tokens_if_cold":79565},"fast_mode":false,"thinking":{"enabled":true},"rate_limits":{"five_hour":{"used_percentage":13,"resets_at":1788571800},"seven_day":{"used_percentage":1,"resets_at":1788858000}}}',
    },
    // The recorded output has percentages and reset times but no quota amount,
    // so it cannot form the engine's spent/quota ArmReading yet.
    expected: null,
  },
]
