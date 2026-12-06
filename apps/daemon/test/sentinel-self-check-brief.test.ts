import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { instant, paneId, ruleId, taskId } from '../../../packages/deciding/src/index.js'
import { questions, writeConfig } from '../../cli/src/install-config.js'
import { boot } from '../src/main.js'

const BRIEF = `## Goal
Make the report say done.

## Intended result
The report file lists every finished row.

## Check

\`\`\`sh
pnpm exec vitest run report
\`\`\`
`

const MATCHING_REPORT = {
  goal: 'Make the report say done.',
  intendedResult: 'The report file lists every finished row.',
  resultReached: true,
  check: 'pnpm exec vitest run report',
  checkOutput: '1 file; 3 tests passed',
}

const OTHER_BRIEF = {
  goal: 'Fix the install script.',
  intendedResult: 'The install script exits 0 on a clean machine.',
  check: 'pnpm exec vitest run install',
}

type Events = Array<Record<string, unknown>>

/** Submit a done sentinel for a row whose brief is BRIEF and return the events the daemon logged. */
async function submitDoneRow(report: Record<string, unknown> | null): Promise<Events> {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-sentinel-self-check-'))
  try {
    const home = join(scratch, 'home')
    const state = join(scratch, 'state')
    const folder = join(scratch, 'instance')
    const taskFolder = join(scratch, 'task')
    const fakeBin = join(scratch, 'bin')
    const instanceState = join(state, 'positronic', 'self-check')
    const run = 'brief-self-check-run'
    const task = 'brief-task'
    await Promise.all([
      mkdir(home, { recursive: true }), mkdir(folder), mkdir(taskFolder), mkdir(fakeBin),
      mkdir(join(instanceState, 'control'), { recursive: true }),
      mkdir(join(instanceState, 'sentinels'), { recursive: true }),
    ])
    await writeFile(join(taskFolder, 'result.md'), 'Produced output.\n')
    if (report !== null) await writeFile(join(taskFolder, 'self-check.json'), JSON.stringify(report))

    const answers = ['self-check', folder, 'codex', '', '']
    const config = await questions(async () => answers.shift()!, home)
    config.lanes.push({ name: 'night', at: '23:00', until: '08:00', on: true })
    await writeConfig(config)
    await writeFile(join(instanceState, 'control', '000-stop.json'), JSON.stringify({
      kind: 'control', verb: 'stop', runId: run, origin: { kind: 'human', via: 'cli' },
    }))
    await writeFile(join(instanceState, 'control', '001-add.json'), JSON.stringify({
      kind: 'add',
      runId: run,
      task: { id: task, budget: 1, minutes: 5, lock: null, cwd: taskFolder, brief: BRIEF },
      origin: { kind: 'human', via: 'cli' },
    }))

    const prepared = await boot(['--config', folder, '--lane', 'night', '--run', run], {
      ...process.env,
      HOME: home,
      PATH: `${fakeBin}:${process.env['PATH'] ?? ''}`,
      XDG_STATE_HOME: state,
    })
    try {
      await prepared.readInputs()
      const startedAt = Date.now()
      await prepared.log.append({
        at: instant(startedAt), kind: 'task.started', task: taskId(task), pane: paneId(`pane-${task}`),
        model: null, effort: null, origin: { kind: 'core', rule: ruleId('daemon-test-start') }, causedBy: null,
      })
      const sentinel = join(instanceState, 'sentinels', `${task}.json`)
      await writeFile(sentinel, JSON.stringify({
        task, finished_at: new Date().toISOString(), elapsed_minutes: 1, status: 'done',
        outcome: 'Produced result.md.', next: null,
        produced: [{ kind: 'finding', title: 'Result', path: 'result.md', lead: 'Produced output.' }],
        checks: [{
          kind: 'self-check', name: 'pnpm exec vitest run report', result: 'passed',
          evidence: '1 file; 3 tests passed',
        }],
      }))
      const fresh = new Date(startedAt + 1000)
      await utimes(sentinel, fresh, fresh)
      await prepared.readInputs()
      return (await prepared.log.events()) as unknown as Events
    } finally {
      await prepared.close()
    }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

const faultDetail = (events: Events): string | undefined => {
  const fault = events.find((event) => event['kind'] === 'fault.raised')?.['fault'] as { detail?: string } | undefined
  return fault?.detail
}

describe('done sentinel self-check against the row brief', () => {
  it('accepts a self-check that names the brief goal, intended result and check', async () => {
    const events = await submitDoneRow(MATCHING_REPORT)
    expect(faultDetail(events)).toBeUndefined()
    expect(events.some((event) => event['kind'] === 'sentinel.seen')).toBe(true)
  }, 20_000)

  it.each([
    ['goal', { goal: OTHER_BRIEF.goal }],
    ['intended result', { intendedResult: OTHER_BRIEF.intendedResult }],
    ['check', { check: OTHER_BRIEF.check }],
    ['goal, intended result and check', OTHER_BRIEF],
  ])('refuses a self-check that names another brief\'s %s', async (_name, other) => {
    const events = await submitDoneRow({ ...MATCHING_REPORT, ...other })
    expect(faultDetail(events)).toMatch(/self-check.*brief/i)
    expect(events.some((event) => event['kind'] === 'sentinel.seen')).toBe(false)
  }, 20_000)

  it('refuses a done sentinel when the self-check report is missing', async () => {
    const events = await submitDoneRow(null)
    expect(faultDetail(events)).toMatch(/self-check.*missing/i)
    expect(events.some((event) => event['kind'] === 'sentinel.seen')).toBe(false)
  }, 20_000)
})
