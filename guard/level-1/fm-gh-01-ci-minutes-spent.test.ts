import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'

describe('FM-GH-01: drafts and stale pushes do not spend the monthly Actions budget', () => {
  it('runs checks only for ready pull requests and cancels superseded runs', async () => {
    const workflow = await readFile(
      new URL('../../.github/workflows/check.yml', import.meta.url),
      'utf8',
    )

    expect(workflow).toContain('types: [opened, synchronize, reopened, ready_for_review]')
    expect(workflow).not.toContain('edited')
    expect(workflow).toContain(
      'group: check-${{ github.event.pull_request.number || github.sha }}-${{ github.event.pull_request.draft }}',
    )
    expect(workflow).toContain('cancel-in-progress: true')
    expect(workflow).toContain('if: ${{ !github.event.pull_request.draft }}')
    expect(workflow).toContain('timeout-minutes: 30')
    // Only docs/** is skipped: tests read README, skill and skeleton markdown.
    expect(workflow).toContain('paths:')
    expect(workflow).toContain("- '**'")
    expect(workflow).toContain("- '!docs/**'")
    expect(workflow).not.toContain('paths-ignore')
  })

  it('scans names only on ready pull requests and cancels superseded scans', async () => {
    const workflow = await readFile(
      new URL('../../.github/workflows/check-names.yml', import.meta.url),
      'utf8',
    )

    expect(workflow).toContain('types: [opened, synchronize, reopened, ready_for_review]')
    // A title or body edit does not rerun CI; the PR is scanned again on its next push.
    expect(workflow).not.toContain('edited')
    expect(workflow).toContain(
      'group: check-names-${{ github.event.pull_request.number }}-${{ github.event.pull_request.draft }}',
    )
    expect(workflow).toContain('cancel-in-progress: true')
    expect(workflow).toContain('if: ${{ !github.event.pull_request.draft }}')
    expect(workflow).toContain('timeout-minutes: 15')
  })
})
