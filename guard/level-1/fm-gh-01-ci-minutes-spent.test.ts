import { readFile, readdir } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'

const workflows = new URL('../../.github/workflows/', import.meta.url)
const readWorkflow = (name: string) => readFile(new URL(name, workflows), 'utf8')

function section(workflow: string, name: string): string {
  const start = workflow.indexOf(`\n${name}:\n`)
  expect(start, name).toBeGreaterThanOrEqual(0)
  return workflow.slice(start + name.length + 3).split(/^[\w-]+:/m)[0]!
}

/** Each workflow uses a flat map of job IDs under jobs, with keys indented four spaces. */
function jobs(workflow: string) {
  const entries = section(workflow, 'jobs').split(/^ {2}([\w-]+):[ \t]*$/m)
  const named = new Map<string, string>()
  for (let i = 1; i < entries.length; i += 2) named.set(entries[i]!, entries[i + 1]!)
  expect(named.size).toBeGreaterThan(0)
  return named
}

describe('FM-GH-01: hosted checks cap runtime and skip drafts', () => {
  it.each([
    ['check.yml', 'check-${{ github.event.pull_request.number || github.sha }}-${{ github.event.pull_request.draft }}'],
    ['check-names.yml', 'check-names-${{ github.event.pull_request.number }}-${{ github.event.pull_request.draft }}'],
  ])('%s skips draft jobs and cancels superseded runs of the same PR', async (name, group) => {
    const workflow = await readWorkflow(name)
    const trigger = section(workflow, 'on')
    expect(trigger).toMatch(/^    types: \[opened, synchronize, reopened, ready_for_review\]$/m)
    expect(trigger.match(/^ {2}[\w_]+:/gm)).toEqual(name === 'check.yml' ? ['  push:', '  pull_request:'] : ['  pull_request:'])
    if (name === 'check.yml') {
      expect(trigger).toMatch(/^  push:\n    branches: \[main\]$/m)
      expect(trigger).toContain("    paths:\n      - '**'\n      - '!docs/**'")
    }
    expect(section(workflow, 'concurrency').split('\n')).toEqual(expect.arrayContaining([
      `  group: ${group}`, '  cancel-in-progress: true',
    ]))
    for (const [job, body] of jobs(workflow)) {
      const condition = job === 'release-candidate' && name === 'check.yml'
        ? "github.event_name == 'push' && github.ref == 'refs/heads/main'"
        : job === 'check' && name === 'check.yml'
          ? 'always() && !github.event.pull_request.draft'
          : '!github.event.pull_request.draft'
      expect(body.split('\n'), job).toContain(`    if: \${{ ${condition} }}`)
    }
  })

  it('bounds every hosted job, including those in reusable workflows', async () => {
    for (const name of (await readdir(workflows)).filter((file) => /\.ya?ml$/.test(file))) {
      for (const [job, body] of jobs(await readWorkflow(name))) {
        const shared = /^    uses: \.\/\.github\/workflows\/([^\n]+)$/m.exec(body)
        if (shared !== null) {
          // GitHub puts the timeout on the jobs in the called workflow.
          expect(section(await readWorkflow(shared[1]!), 'on')).toMatch(/^  workflow_call:/m)
          continue
        }
        expect(body, `${name} / ${job}`).toMatch(/^    timeout-minutes: [1-9]\d*$/m)
      }
    }
  })
})
