import type { AdapterFixture } from '../fixtures.js'

/**
 * OpenCode output, ported verbatim. The start failure is the 5 October probe,
 * which wrote `<home>` for the home directory; the refusal is the line the
 * runner trial measured on OpenCode 2.0.20. No OpenCode pane screen or usage
 * print has been recorded yet.
 */
export const OPENCODE_FIXTURES: readonly AdapterFixture[] = [
  {
    harness: 'opencode',
    version: 'not-recorded',
    sourceFile: 'planning/probes/harnesses/opencode.md',
    operation: 'readiness',
    input: {
      kind: 'command-output',
      text: "PlatformError: Unknown: FileSystem.open (<home>/.local/share/opencode/log/opencode.log)\n    at nb (/$bunfs/root/opencode:25:49106)\n    at <anonymous> (/$bunfs/root/opencode:25:47760)\n    at guarded (internal:shared:112:26)\n    at processTicksAndRejections (native:7:39) {\n  [cause]: Error: EPERM: operation not permitted, open '<home>/.local/share/opencode/log/opencode.log'\n}",
    },
    expected: {
      kind: 'unreadable',
      detail: "opencode did not start: PlatformError: Unknown: FileSystem.open (<home>/.local/share/opencode/log/opencode.log)",
    },
  },
  {
    harness: 'opencode',
    version: '2.0.20',
    sourceFile: 'assistant/.claude/skills/trialling-a-runner/SKILL.md',
    operation: 'readiness',
    input: { kind: 'screen', text: 'Permission denied: shell' },
    // "A denied command prints `Permission denied: shell` and the pane carries on."
    expected: { kind: 'refusal' },
  },
]
