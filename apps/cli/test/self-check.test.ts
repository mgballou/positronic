import { exec as childExec, execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { describe, expect, it } from 'vitest'

import { preamble } from '../src/preamble.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '../../..')
const fixtures = join(root, 'packages/deciding/test/fixtures/goal-briefs')
const bin = join(root, 'apps/cli/src/bin.ts')
const tsx = join(root, 'node_modules/.bin/tsx')
const exec = promisify(execFile)
const execShell = promisify(childExec)
const briefPath = join(fixtures, 'goal-led.md')
const goal = 'Read a brief goal, intended result, and check without dictating the work.'
const intendedResult = 'A reader returns those three parts, and the self-check reports against the goal.'

const run = (args: string[]) => exec(tsx, [bin, 'brief', 'check', ...args], { cwd: root, encoding: 'utf8' })

async function fakeAgent(prompt: string) {
  const goal = /Use this exact goal: ([\s\S]*?)\. Run this exact check:/.exec(prompt)?.[1]
  const result = /The brief's intended result is: ([^\n]*)\n/.exec(prompt)?.[1]
  const check = /Run this exact check: ([\s\S]*?) Write `([^`]+)` with this GoalReport shape/.exec(prompt)
  if (!goal || !result || !check?.[1] || !check[2] || !prompt.includes('"resultReached": true')) {
    throw new Error('The self-check prompt must provide the goal, check, report path, and GoalReport shape')
  }

  const output = await execShell(check[1], { cwd: root, encoding: 'utf8' })
  const checkOutput = `${output.stdout}${output.stderr}`
  return {
    reportName: check[2],
    report: {
      goal,
      intendedResult: result,
      resultReached: checkOutput.includes('goal self-check fixture passed'),
      check: check[1],
      checkOutput,
    },
  }
}

describe('goal self-check', () => {
  it('asks the agent to report against the brief goal in the GoalReport shape', async () => {
    const brief = await readFile(briefPath, 'utf8')
    const prompt = preamble({ folder: '/work/project' } as never, brief)

    expect(prompt).toContain(`Use this exact goal: ${goal}`)
    expect(prompt).toContain('"goal": "the exact goal from your brief"')
    expect(prompt).toContain(`The brief's intended result is: ${intendedResult}`)
    expect(prompt).toContain('"intendedResult": "the exact intended result from your brief"')
    expect(prompt).toContain('"resultReached": true')
    expect(prompt).toContain('"check": "the exact check from your brief"')
    expect(prompt).toContain('"checkOutput": "the output from running the brief')
    expect(prompt).toContain('self-check.json')
  })

  it('accepts a report that answers the brief goal', async () => {
    const report = join(fixtures, 'self-check-answers-goal.json')
    const result = await run(['--self-check', report, briefPath])

    expect(result.stdout).toContain('Self-check passed')
  })

  it('rejects a report against a different goal with the goal issue', async () => {
    const report = join(fixtures, 'self-check-wrong-goal.json')
    const failure = await run(['--self-check', report, briefPath]).then(
      () => null,
      (error: unknown) => error as { code?: number; stdout?: string; stderr?: string },
    )

    expect(failure?.code).toBe(1)
    expect(`${failure?.stdout ?? ''}${failure?.stderr ?? ''}`).toContain('goal')
  })

  it('refuses a malformed report with a reason', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'positronic-self-check-'))
    const report = join(directory, 'report.json')
    try {
      await writeFile(report, JSON.stringify({ goal, intendedResult, resultReached: 'yes' }))
      const failure = await run(['--self-check', report, briefPath]).then(
        () => null,
        (error: unknown) => error as { code?: number; stdout?: string; stderr?: string },
      )

      expect(failure?.code).toBe(1)
      expect(`${failure?.stdout ?? ''}${failure?.stderr ?? ''}`).toContain('Malformed self-check report')
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('rejects a report written against a different intended result', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'positronic-self-check-'))
    const report = join(directory, 'report.json')
    try {
      await writeFile(report, JSON.stringify({ goal, intendedResult: 'Something else.', resultReached: true, check: 'pnpm test', checkOutput: 'Tests passed.' }))
      const failure = await run(['--self-check', report, briefPath]).then(
        () => null,
        (error: unknown) => error as { code?: number; stdout?: string; stderr?: string },
      )

      expect(failure?.code).toBe(1)
      expect(failure?.stdout).toContain('Issues: intendedResult')
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

})

describe('goal self-check against the check and result', () => {
  it('rejects a report tied to a different check command', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'positronic-self-check-'))
    const report = join(directory, 'report.json')
    try {
      await writeFile(report, JSON.stringify({ goal, intendedResult, resultReached: true, check: 'echo unrelated', checkOutput: 'all good' }))
      const failure = await run(['--self-check', report, briefPath]).then(
        () => null,
        (error: unknown) => error as { code?: number; stdout?: string; stderr?: string },
      )

      expect(failure?.code).toBe(1)
      expect(`${failure?.stdout ?? ''}${failure?.stderr ?? ''}`).toContain('check')
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('rejects a report that says the result was not reached', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'positronic-self-check-'))
    const report = join(directory, 'report.json')
    try {
      await writeFile(report, JSON.stringify({ goal, intendedResult, resultReached: false, check: 'pnpm test', checkOutput: 'Tests failed.' }))
      const failure = await run(['--self-check', report, briefPath]).then(
        () => null,
        (error: unknown) => error as { code?: number; stdout?: string; stderr?: string },
      )

      expect(failure?.code).toBe(1)
      expect(`${failure?.stdout ?? ''}${failure?.stderr ?? ''}`).toContain('resultReached')
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
})

describe('fake agent self-check run', () => {
  it('runs the brief check, writes its report, and validates it through the CLI', async () => {
    const agentBriefPath = join(fixtures, 'self-check-agent-run.md')
    const brief = await readFile(agentBriefPath, 'utf8')
    const prompt = preamble({ folder: '/work/project' } as never, brief)
    const agentOutput = await fakeAgent(prompt)
    const directory = await mkdtemp(join(tmpdir(), 'positronic-agent-self-check-'))
    const reportPath = join(directory, agentOutput.reportName)
    try {
      await writeFile(reportPath, JSON.stringify(agentOutput.report))
      const result = await run(['--self-check', reportPath, agentBriefPath])

      expect(result.stdout).toContain('Self-check passed')
      expect(result.stdout).toContain(`Goal: ${agentOutput.report.goal}`)
      expect(result.stdout).toContain(`Check: ${agentOutput.report.check}`)
      expect(result.stdout).toContain('goal self-check fixture passed')
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }, 20_000)
})
