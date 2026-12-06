import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'

describe('FM-GH-01: draft and stale pull requests do not spend CI minutes', () => {
  it('runs checks only for ready pull requests and cancels superseded runs', async () => {
    const workflow = await readFile(
      new URL('../.github/workflows/check.yml', import.meta.url),
      'utf8',
    )

    expect(workflow).toContain('types: [opened, synchronize, reopened, ready_for_review]')
    expect(workflow).not.toContain('edited')
    expect(workflow).toContain('if: ${{ !github.event.pull_request.draft }}')
    expect(workflow).toContain('cancel-in-progress: true')
    expect(workflow).toContain('timeout-minutes: 30')
    // Only docs/** is skipped: tests read README, skill and skeleton markdown.
    expect(workflow).toContain('paths:')
    expect(workflow).toContain("- '**'")
    expect(workflow).toContain("- '!docs/**'")
    expect(workflow).not.toContain('paths-ignore')
  })
})
