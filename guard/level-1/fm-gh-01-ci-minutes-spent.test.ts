import { readFile, readdir } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'

type Job = {
  if?: string
  uses?: string
  'timeout-minutes'?: number
}

type Workflow = {
  on: unknown
  concurrency?: unknown
  jobs: Record<string, Job>
}

type WorkflowPolicy = {
  triggers: Record<string, unknown>
  prConcurrencyGroup?: string
}

const workflows = new URL('../../.github/workflows/', import.meta.url)
const listWorkflows = async () => (await readdir(workflows)).filter((file) => /\.ya?ml$/.test(file))
const readWorkflow = async (name: string) =>
  parse(await readFile(new URL(name, workflows), 'utf8')) as Workflow

const readyPullRequest = { types: ['opened', 'synchronize', 'reopened', 'ready_for_review'] }

// Every new workflow or event must be checked for a route around the PR gates.
const workflowPolicies: Record<string, WorkflowPolicy> = {
  'check-jobs.yml': { triggers: { workflow_call: expect.anything() } },
  'check-names.yml': {
    triggers: { pull_request: readyPullRequest },
    prConcurrencyGroup: 'check-names-${{ github.event.pull_request.number }}-${{ github.event.pull_request.draft }}',
  },
  'check.yml': {
    triggers: {
      push: { branches: ['main'] },
      pull_request: { ...readyPullRequest, paths: ['**', '!docs/**'] },
    },
    prConcurrencyGroup: 'check-${{ github.event.pull_request.number || github.sha }}-${{ github.event.pull_request.draft }}',
  },
  'clean-install.yml': { triggers: { workflow_dispatch: null } },
  'release.yml': { triggers: { push: { tags: ['v*'] }, workflow_dispatch: null } },
}

describe('FM-GH-01: hosted checks cap runtime and skip drafts', () => {
  it('allows only the trigger configurations covered by this guard', async () => {
    expect((await listWorkflows()).sort()).toEqual(Object.keys(workflowPolicies).sort())
    for (const [name, { triggers, prConcurrencyGroup }] of Object.entries(workflowPolicies)) {
      expect((await readWorkflow(name)).on, `${name} triggers`).toEqual(triggers)
      expect(prConcurrencyGroup !== undefined, `${name} has a PR gating policy`)
        .toBe(Object.hasOwn(triggers, 'pull_request'))
    }
  })

  it.each(Object.entries(workflowPolicies).filter(([, policy]) => policy.prConcurrencyGroup !== undefined))(
    '%s skips draft jobs and cancels superseded runs of the same PR',
    async (name, { prConcurrencyGroup }) => {
      const workflow = await readWorkflow(name)
      expect(workflow.concurrency).toMatchObject({ group: prConcurrencyGroup, 'cancel-in-progress': true })
      for (const [job, definition] of Object.entries(workflow.jobs)) {
        const condition = job === 'release-candidate' && name === 'check.yml'
          ? "github.event_name == 'push' && github.ref == 'refs/heads/main'"
          : job === 'check' && name === 'check.yml'
            ? 'always() && !github.event.pull_request.draft'
            : '!github.event.pull_request.draft'
        expect(definition.if, job).toBe(`\${{ ${condition} }}`)
      }
    },
  )

  it('bounds every hosted job, including those in reusable workflows', async () => {
    for (const name of await listWorkflows()) {
      const jobs = Object.entries((await readWorkflow(name)).jobs)
      expect(jobs, name).not.toHaveLength(0)
      for (const [job, definition] of jobs) {
        const shared = /^\.\/\.github\/workflows\/([^/]+\.ya?ml)$/.exec(definition.uses ?? '')
        if (shared !== null) {
          // GitHub puts the timeout on the jobs in the called workflow.
          const called = await readWorkflow(shared[1]!)
          expect(called.on, shared[1]).toHaveProperty('workflow_call')
          continue
        }
        const timeout = definition['timeout-minutes']
        expect(typeof timeout === 'number' && Number.isInteger(timeout) && timeout > 0, `${name} / ${job}`).toBe(true)
      }
    }
  })
})
