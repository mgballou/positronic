import type { AdapterFixture } from '../fixtures.js'

/**
 * Copilot CLI output, ported verbatim from the 5 October probe. The probe
 * wrote `<home>` for the home directory. No Copilot pane screen or usage print
 * has been recorded yet.
 */
export const COPILOT_FIXTURES: readonly AdapterFixture[] = [
  {
    harness: 'copilot',
    // The failing run printed no version; the retry four minutes later printed 1.0.88.
    version: 'not-recorded',
    sourceFile: 'planning/probes/harnesses/copilot-cli.md',
    operation: 'readiness',
    input: {
      kind: 'command-output',
      text: "Failed to extract bundled package: Error: EPERM: operation not permitted, mkdir '<home>/Library/Caches/copilot'\n    at async Object.mkdir (node:internal/fs/promises:1564:10)\n    at async hf (sea-loader.js:8:56403)\n    at async df (sea-loader.js:10:78) {\n  errno: -1,\n  code: 'EPERM',\n  syscall: 'mkdir',\n  path: '<home>/Library/Caches/copilot'\n}",
    },
    expected: {
      kind: 'unreadable',
      detail:
        "copilot did not start: Failed to extract bundled package: Error: EPERM: operation not permitted, mkdir '<home>/Library/Caches/copilot'",
    },
  },
]
