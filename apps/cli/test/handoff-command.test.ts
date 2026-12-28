/**
 * `positronic handoff` drives the engine's handoff lifecycle from the
 * command line, with the harness and chat injected at the command boundary.
 */

import { execFile, execFileSync } from 'node:child_process'
import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { handoffWorktreePath, repository } from '@positronic/runtime'
import type { HandoffPorts } from '@positronic/runtime'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { handoffCommand } from '../src/handoff-command.js'
import { handoffsDir } from '../src/handoff-command.js'
import { stateDir } from '../src/control.js'
import { questions, writeConfig, type InstallConfig } from '../src/install-config.js'

const box = { root: '', config: undefined as InstallConfig | undefined, priorStateHome: undefined as string | undefined, priorGitCeiling: undefined as string | undefined }
beforeEach(async () => {
  box.root = await mkdtemp(join(tmpdir(), 'positronic-handoff-'))
  box.priorStateHome = process.env['XDG_STATE_HOME']
  box.priorGitCeiling = process.env['GIT_CEILING_DIRECTORIES']
  process.env['XDG_STATE_HOME'] = join(box.root, 'xdg-state')
  process.env['GIT_CEILING_DIRECTORIES'] = box.root
  const answers = ['day-job', join(box.root, 'instance'), 'claude', 'cursor,codex', 'night@23:00-08:00,morning@08:00-12:00']
  box.config = await questions(async () => answers.shift() ?? '', join(box.root, 'home'))
  await mkdir(box.config.folder, { recursive: true })
})
afterEach(async () => {
  if (box.priorStateHome === undefined) delete process.env['XDG_STATE_HOME']
  else process.env['XDG_STATE_HOME'] = box.priorStateHome
  if (box.priorGitCeiling === undefined) delete process.env['GIT_CEILING_DIRECTORIES']
  else process.env['GIT_CEILING_DIRECTORIES'] = box.priorGitCeiling
  await rm(box.root, { recursive: true, force: true })
})

const config = (): InstallConfig => {
  if (box.config === undefined) throw new Error('no config')
  return box.config
}

const gitForPath = (program: string, args: string[]): string => execFileSync(program, args, { encoding: 'utf8' })

const fakes = () => {
  const calls: string[] = []
  const delivered: { pane: string; body: string }[] = []
  const ports: HandoffPorts = {
    harness: {
      start: async ({ repo }) => { calls.push(`start ${repo}`); return 'session-9' },
      stop: async (id, stop) => { calls.push(`stop ${id} ${stop}`) },
      resume: async (id, reply) => { calls.push(`resume ${id} ${reply}`) },
    },
    reportBack: {
      resolver: { resolve: (role, instance) => (role === 'chat' && instance === 'day-job' ? 'chat-pane' : null) },
      deliver: async (pane, body) => { delivered.push({ pane, body }) },
    },
  }
  return { calls, delivered, ports }
}

const idFrom = (stdout: string): string => stdout.split(/\s/)[0] ?? ''

describe('positronic handoff', () => {
  it('starts, stops twice, resumes the same session, finishes and lists open handoffs', async () => {
    const { calls, delivered, ports } = fakes()
    const project = join(box.root, 'project')
    await mkdir(project)
    execFileSync('git', ['init', project])
    const run = (args: string[]) => handoffCommand([...args, '--folder', config().folder], config(), () => ports)

    const started = await run(['handoff', project, '--ask', 'Build the ticket', '--stop-after', 'spec', '--stop-after', 'review'])
    expect(started).toMatchObject({ code: 0, stderr: '' })
    const id = idFrom(started.stdout)
    expect(started.stdout).toContain('working')

    const expectedHandoffs = join(box.root, 'xdg-state', 'positronic', 'day-job', 'work', 'handoffs')
    expect(handoffsDir(config())).toBe(expectedHandoffs)
    const record = await repository('workRecord').read(join(expectedHandoffs, `${id}.json`))
    expect(record).toMatchObject({
      origin: 'handoff', harness: 'cursor', integrationLane: 'day-job-cursor',
      returnAddress: { role: 'chat', instance: 'day-job' },
    })

    expect((await run(['handoff', 'stop', id, '--at', 'spec'])).code).toBe(0)
    expect((await run(['handoffs'])).stdout).toContain(`${id}  needs-person  yours: answer stop spec`)
    expect((await run(['handoff', 'resume', id, '--reply', 'Looks right'])).code).toBe(0)
    expect((await run(['handoffs'])).stdout).toContain(`${id}  working  agent`)
    expect((await run(['handoff', 'stop', id, '--at', 'review'])).code).toBe(0)
    expect((await run(['handoff', 'resume', id, '--reply', 'Fix the comments'])).code).toBe(0)
    const finished = await run(['handoff', 'finish', id, '--outcome', 'Opened PR 12', '--next', 'Merge after CI'])
    expect(finished).toMatchObject({ code: 0, stderr: '' })

    expect((await run(['handoffs'])).stdout).toBe('No open handoffs.\n')
    expect(calls).toEqual([
      `start ${project}`, 'stop session-9 spec', 'resume session-9 Looks right',
      'stop session-9 review', 'resume session-9 Fix the comments',
    ])
    expect(delivered.map((report) => report.pane)).toEqual(['chat-pane', 'chat-pane', 'chat-pane'])
    expect(delivered.at(-1)?.body).toContain('Opened PR 12')
  })

})

describe('positronic handoff --row validation', () => {
  it('refuses an unknown row before creating a handoff or starting an agent', async () => {
    const { calls, ports } = fakes()
    const result = await handoffCommand(['handoff', config().folder, '--ask', 'Build', '--row', 'missing-row'], config(), () => ports)
    expect(result).toMatchObject({ code: 2, stderr: expect.stringContaining('no queue holds missing-row') })
    expect(calls).toEqual([])
    await expect(access(handoffsDir(config()))).rejects.toThrow()
  })

  it.each(['archive', 'staged', 'unconfigured', 'disabled', 'pending'])('refuses a row filed only in %s', async (lane) => {
    const { calls, ports } = fakes()
    config().lanes.push({ name: 'disabled', on: false, at: '13:00', until: '14:00' })
    const queue = join(config().folder, 'queue', lane)
    await mkdir(queue, { recursive: true })
    await writeFile(join(queue, 'rows.json'), JSON.stringify([
      { name: 'build-row', brief: 'Build', cwd: config().folder, budget_minutes: 5, lane: 'disabled' },
    ]))
    const result = await handoffCommand(['handoff', config().folder, '--ask', 'Build', '--row', 'build-row'], config(), () => ports)
    expect(result).toMatchObject({ code: 2, stderr: expect.stringContaining('no queue holds build-row') })
    expect(calls).toEqual([])
    await expect(access(handoffsDir(config()))).rejects.toThrow()
  })

  it.each([
    ['night', 'morning'], ['night', 'night'], ['night', 'pending'],
    ['pending', 'control'], ['control', 'control'], ['pending', 'pending'], ['night', 'control'],
  ])('refuses an ambiguous row in %s and %s', async (first, second) => {
    const { calls, ports } = fakes()
    for (const [index, source] of [first, second].entries()) {
      const brief = `Task ${index + 1}`
      if (source === 'control') {
        const control = join(stateDir(config().name, process.env), 'control')
        await mkdir(control, { recursive: true })
        await writeFile(join(control, `add-${index}.json`), JSON.stringify({
          kind: 'add', runId: 'night-run', origin: { kind: 'human', via: 'cli' },
          task: { id: 'build-row', brief, cwd: config().folder, lock: null, budget: 0, minutes: 5 },
        }))
      } else {
        const queue = join(config().folder, 'queue', source)
        await mkdir(queue, { recursive: true })
        await writeFile(join(queue, `rows-${index}.json`), JSON.stringify([
          { name: 'build-row', brief, cwd: config().folder, budget_minutes: 5 },
        ]))
      }
    }
    const result = await handoffCommand(['handoff', config().folder, '--ask', 'Build', '--row', 'build-row'], config(), () => ports)
    expect(result).toMatchObject({ code: 2, stderr: expect.stringContaining('build-row is ambiguous') })
    expect(calls).toEqual([])
    await expect(access(handoffsDir(config()))).rejects.toThrow()
  })

  it.each([
    { second: { brief: 'Another task' }, refusal: 'build-row is ambiguous' },
    { second: null, refusal: 'invalid queued row build-row' },
  ])('refuses a directory file with $refusal', async ({ second, refusal }) => {
    const { calls, ports } = fakes()
    const queue = join(config().folder, 'queue', 'night')
    await mkdir(queue, { recursive: true })
    const row = { name: 'build-row', cwd: config().folder, budget_minutes: 5 }
    const tasks = second === null ? [row] : [{ ...row, brief: 'Build' }, { ...row, ...second }]
    await writeFile(join(queue, 'rows.json'), JSON.stringify({ tasks }))
    const result = await handoffCommand(['handoff', config().folder, '--ask', 'Build', '--row', 'build-row'], config(), () => ports)
    expect(result).toMatchObject({ code: 2, stderr: expect.stringContaining(refusal) })
    expect(calls).toEqual([])
  })

})

describe('positronic handoff --row and a dropped row', () => {
  const inbox = async (edits: readonly (readonly ['add' | 'drop', run?: string])[]) => {
    const control = join(stateDir(config().name, process.env), 'control')
    await mkdir(control, { recursive: true })
    for (const [index, [kind, runId = 'night-run']] of edits.entries()) {
      await writeFile(join(control, `${1000 + index}-${kind}.json`), JSON.stringify({
        kind, runId, origin: { kind: 'human', via: 'cli' },
        ...(kind === 'drop' ? { task: 'build-row', why: 'not needed' }
          : { task: { id: 'build-row', brief: 'Build', cwd: config().folder, lock: null, budget: 0, minutes: 5 } }),
      }))
    }
  }
  const handOff = async () => {
    const { calls, ports } = fakes()
    const result = await handoffCommand(['handoff', config().folder, '--ask', 'Build', '--row', 'build-row'], config(), () => ports)
    return { result, calls }
  }

  it('refuses a row the control inbox added and then dropped', async () => {
    await inbox([['add'], ['drop']])
    const { result, calls } = await handOff()
    expect(result).toMatchObject({ code: 2, stderr: expect.stringContaining('no queue holds build-row') })
    expect(calls).toEqual([])
  })

  it.each([
    ['dropped and added again', [['add'], ['drop'], ['add']]],
    ['dropped before it was added', [['drop'], ['add']]],
    ['dropped by another run', [['add'], ['drop', 'other-run']]],
    ['added to two runs and dropped by one', [['add'], ['add', 'other-run'], ['drop', 'other-run']]],
  ] as const)('starts a control-inbox row %s', async (_what, edits) => {
    await inbox(edits)
    const { result, calls } = await handOff()
    expect(result).toMatchObject({ code: 0, stdout: expect.stringContaining('build-row working') })
    expect(calls).toHaveLength(1)
  })

  it('keeps a row its queue file still holds when a run drops it', async () => {
    const queue = join(config().folder, 'queue', 'night')
    await mkdir(queue, { recursive: true })
    await writeFile(join(queue, 'rows.json'), JSON.stringify([
      { name: 'build-row', brief: 'Build', cwd: config().folder, budget_minutes: 5 },
    ]))
    await inbox([['drop']])
    expect((await handOff()).result).toMatchObject({ code: 0 })
  })
})

describe('positronic handoff --row and --spent', () => {
  it('accepts a row submitted through the control inbox', async () => {
    const { ports } = fakes()
    const control = join(stateDir(config().name, process.env), 'control')
    await mkdir(control, { recursive: true })
    await writeFile(join(control, 'add.json'), JSON.stringify({
      kind: 'add', runId: 'night-run', origin: { kind: 'human', via: 'cli' },
      task: { id: 'inbox-row', brief: 'Build', cwd: config().folder, lock: null, budget: 0, minutes: 5 },
    }))
    const result = await handoffCommand(['handoff', config().folder, '--ask', 'Build', '--row', 'inbox-row'], config(), () => ports)
    expect(result).toMatchObject({ code: 0, stdout: expect.stringContaining('inbox-row working') })
  })

  it('starts an abandoned row again once its previous agent is gone', async () => {
    const { calls, ports } = fakes()
    let agentPresent = true
    const harness = { ...ports.harness, hasSession: async () => agentPresent }
    const run = (...args: string[]) => handoffCommand(['handoff', ...args], config(), () => ({ ...ports, harness }))
    const queue = join(config().folder, 'queue', 'pending')
    await mkdir(queue, { recursive: true })
    await writeFile(join(queue, 'row.json'), JSON.stringify({ name: 'build-row', brief: 'Build', cwd: config().folder, budget_minutes: 5 }))
    const start = (ask: string) => run(config().folder, '--ask', ask, '--row', 'build-row')

    expect((await start('First ask')).code).toBe(0)
    expect((await run('abandon', 'build-row')).code).toBe(0)
    expect((await start('Second ask')).code).toBe(1)
    expect(calls).toHaveLength(1)
    agentPresent = false
    const starts = await Promise.all([start('Second ask'), start('Second ask')])
    expect(starts.map(({ code }) => code).sort()).toEqual([0, 1])
    expect(calls).toHaveLength(2)
    expect(await repository('workRecord').read(join(handoffsDir(config()), 'build-row.json')))
      .toMatchObject({ brief: 'Second ask', state: 'working' })
  })

  it('records what a handoff spent once, however often its finish is run, and refuses a bad amount', async () => {
    const { ports } = fakes()
    const project = join(box.root, 'project')
    await mkdir(project)
    execFileSync('git', ['init', project])
    const spending: InstallConfig = { ...config(), integrations: [{ name: 'day-job-cursor', harness: 'cursor', modelFamilies: [] }] }
    const run = (args: string[]) => handoffCommand([...args, '--folder', spending.folder], spending, () => ports)
    const ledger = join(box.root, 'xdg-state', 'positronic', 'day-job', 'readings', 'lane-usage', 'day-job-cursor.jsonl')
    const queue = join(spending.folder, 'queue', 'night')
    await mkdir(queue, { recursive: true })
    await writeFile(join(queue, 'rows.json'), JSON.stringify([{ name: 'build-row', brief: 'Build', cwd: project, budget_minutes: 5 }]))
    const started = await run(['handoff', project, '--ask', 'Build', '--row', 'build-row', '--stop-after', 'spec'])
    expect(idFrom(started.stdout)).toBe('build-row')

    expect((await run(['handoff', 'finish', 'build-row', '--outcome', 'Done', '--spent', '-1'])).code).toBe(2)
    expect((await run(['handoff', 'finish', 'build-row', '--outcome', 'Done', '--unit', 'USD'])).code).toBe(2)
    expect((await run(['handoff', 'stop', 'build-row', '--at', 'spec', '--spent', '1'])).code).toBe(2)
    expect((await run(['handoff', 'abandon', 'build-row', '--row', 'build-row'])).code).toBe(2)
    await run(['handoff', 'stop', 'build-row', '--at', 'spec'])
    expect((await run(['handoff', 'finish', 'build-row', '--outcome', 'Done', '--spent', '4'])).code).toBe(1)
    await expect(access(ledger)).rejects.toThrow()

    await run(['handoff', 'resume', 'build-row', '--reply', 'Go on'])
    // A sentinel that cannot be written fails the finish after the spend is recorded.
    const sentinels = join(box.root, 'xdg-state', 'positronic', 'day-job', 'sentinels')
    await writeFile(sentinels, 'in the way')
    expect((await run(['handoff', 'finish', 'build-row', '--outcome', 'Done', '--spent', '4'])).code).toBe(1)
    await rm(sentinels)
    expect((await run(['handoff', 'finish', 'build-row', '--outcome', 'Done', '--spent', '4'])).code).toBe(0)

    const lines = (await readFile(ledger, 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line) as unknown)
    expect(lines).toEqual([expect.objectContaining({ sourceEventId: 'build-row', amount: 4, unit: 'USD' })])
  })
})

describe('positronic handoff refusals and failures', () => {
  it('refuses a harness the instance does not allow, before launching', async () => {
    const { calls, ports } = fakes()
    const refused = await handoffCommand(
      ['handoff', '/tmp/project', '--ask', 'Build', '--harness', 'pi', '--folder', config().folder], config(), () => ports,
    )
    expect(refused.code).toBe(2)
    expect(refused.stderr).toContain('pi is not a task harness')
    expect(calls).toEqual([])
  })

  it('reports a failed launch and retries it', async () => {
    const { calls, ports } = fakes()
    const project = join(box.root, 'plain-project')
    await mkdir(project)
    const { start } = ports.harness
    let fail = true
    const flaky: HandoffPorts = {
      ...ports,
      harness: { ...ports.harness, start: async (launch) => {
        if (fail) { fail = false; throw new Error('cursor would not start') }
        return start(launch)
      } },
    }
    const run = (args: string[]) => handoffCommand([...args, '--folder', config().folder], config(), () => flaky)

    const failed = await run(['handoff', project, '--ask', 'Build'])
    expect(failed.code).toBe(1)
    expect(failed.stderr).toContain('cursor would not start')
    const id = idFrom(failed.stderr.replace(/^Handoff /, ''))
    expect((await run(['handoffs'])).stdout).toContain(`${id}  needs-person  yours: retry or abandon the failed start`)

    expect((await run(['handoff', 'retry', id])).code).toBe(0)
    expect(calls).toEqual([`start ${project}`])
  })
})

describe('handoff worktree path reporting', () => {
  it('does not turn a saved start into an error when the folder has no Git worktree path', async () => {
    const { ports } = fakes()
    const folder = join(box.root, 'plain-folder')
    await mkdir(folder)
    const started = await handoffCommand(
      ['handoff', folder, '--ask', 'Build'], config(), () => ports,
    )

    expect(started).toMatchObject({ code: 0, stderr: '' })
    expect(started.stdout).toContain('working in')
    expect(started.stdout).not.toContain(', worktree ')
    const id = idFrom(started.stdout)
    const record = await repository('workRecord').read(join(handoffsDir(config()), `${id}.json`))
    expect(record).toMatchObject({ id, repo: folder, state: 'working' })
  })

  it('surfaces worktree path errors other than a non-Git folder', async () => {
    const { calls, ports } = fakes()
    const missing = join(box.root, 'missing-folder')
    const refused = await handoffCommand(
      ['handoff', missing, '--ask', 'Build'], config(), () => ports,
    )

    expect(refused.code).toBe(1)
    expect(refused.stderr).toContain('ENOENT')
    expect(calls).toEqual([])
  })
})

describe('blocked handoff startup', () => {
  it('returns a retryable nonzero result for blocked startup and counts retry attempts', async () => {
    config().runtime = join(box.root, 'configured release')
    const { ports } = fakes()
    const project = join(box.root, 'plain-project')
    await mkdir(project)
    ports.harness.start = async () => ({
      sessionId: 'session-9', readiness: 'blocked', detail: 'Cursor sign-in required',
    })
    const run = (args: string[]) => handoffCommand([...args, '--folder', config().folder], config(), () => ports)

    const first = await run(['handoff', project, '--ask', 'Build the ticket'])
    expect(first.code).toBe(1)
    expect(first.stderr).toContain('Cursor sign-in required')
    const id = first.stderr.match(/Handoff (h-[a-z0-9]+) start failed/)?.[1]
    expect(id).toMatch(/^h-/)
    const retry = `Retry: '${config().runtime}' handoff retry ${id} --folder '${config().folder}'`
    expect(first.stderr).toContain(retry)

    const retried = await run(['handoff', 'retry', id ?? 'h-missing'])
    expect(retried.code).toBe(1)
    expect(retried.stderr).toContain(retry)
    const record = await repository('workRecord').read(join(handoffsDir(config()), `${id}.json`))
    expect(record).toMatchObject({
      state: 'needs-person',
      handoff: { readiness: 'blocked', failure: { operation: 'start', attempts: 2, reason: 'Cursor sign-in required' } },
    })
  })
})

describe('the positronic command', () => {
  const bin = fileURLToPath(new URL('../src/bin.ts', import.meta.url))
  const tsx = fileURLToPath(new URL('../../../node_modules/.bin/tsx', import.meta.url))
  const exec = promisify(execFile)

  it('runs the real CLI handoff lifecycle through a recorded-ready fake Herdr session and wall-clock records', async () => {
    await writeConfig(config())
    const repo = join(box.root, 'project')
    await mkdir(repo)
    await writeFile(join(repo, 'README.md'), 'fake handoff repository\n')
    await exec('git', ['init', repo])
    await exec('git', ['-C', repo, 'config', 'user.name', 'Handoff Test'])
    await exec('git', ['-C', repo, 'config', 'user.email', 'handoff-test@example.invalid'])
    await exec('git', ['-C', repo, 'add', 'README.md'])
    await exec('git', ['-C', repo, '-c', 'commit.gpgsign=false', 'commit', '-m', 'initial fixture'])
    const stubs = join(box.root, 'bin')
    await mkdir(stubs)
    const log = join(box.root, 'herdr.log')
    await writeFile(join(stubs, 'herdr'), [
      '#!/bin/sh',
      'printf "%s\\n" "$*" >> "$POSITRONIC_TEST_HERDR_LOG"',
      'case " $* " in',
      '  *" workspace create "*) printf \'{"result":{"root_pane":{"pane_id":"pane-fixture"},"workspace":{"workspace_id":"workspace-fixture"}}}\\n\' ;;',
      '  *" pane list "*) printf \'{"result":{"panes":[{"pane_id":"pane-fixture"}]}}\\n\' ;;',
      '  *" pane read "*) printf \'• Done reading the brief\\n› Ask Codex to do anything\\n\' ;;',
      '  *" agent get "*) printf \'{"result":{"agent":{"agent_status":"working"}}}\\n\' ;;',
      '  *) printf \'{}\\n\' ;;',
      'esac',
      '',
    ].join('\n'))
    await chmod(join(stubs, 'herdr'), 0o755)
    const env = {
      ...process.env,
      HOME: join(box.root, 'home'),
      POSITRONIC_TEST_HERDR_LOG: log,
      PATH: `${stubs}:${process.env['PATH'] ?? ''}`,
    }

    const startedAt = Date.now()
    const { stdout } = await exec(tsx, [bin, 'handoff', repo, '--ask', 'Build the ticket', '--stop-after', 'review', '--harness', 'codex', '--model', 'gpt-5.3-codex', '--folder', config().folder], { env })
    const finishedAt = Date.now()
    const id = idFrom(stdout)
    expect(id).toMatch(/^h-[a-f0-9]+$/)
    const worktree = await handoffWorktreePath(stateDir(config().name, process.env), config().name, repo, id, gitForPath)
    expect(stdout).toContain(`${id} working in ${repo} on codex, session ${id}, worktree ${worktree}`)

    await exec(tsx, [bin, 'handoff', 'stop', id, '--at', 'review', '--folder', config().folder], { env })
    await exec(tsx, [bin, 'handoff', 'resume', id, '--reply', 'Proceed with the review notes', '--folder', config().folder], { env })
    await exec(tsx, [bin, 'handoff', 'finish', id, '--outcome', 'Verified through the recorded harness', '--folder', config().folder], { env })
    await access(worktree)
    const { stdout: open } = await exec(tsx, [bin, 'handoffs', '--folder', config().folder], { env })
    expect(open).toBe('No open handoffs.\n')
    const record = await repository('workRecord').read(join(handoffsDir(config()), `${id}.json`))
    expect(record).toMatchObject({ id, origin: 'handoff', harness: 'codex', repo, brief: 'Build the ticket', state: 'done', handoff: { sessionId: id, lastReply: 'Proceed with the review notes' } })
    const createdAt = Date.parse(record?.createdAt ?? '')
    expect(createdAt).toBeGreaterThanOrEqual(startedAt)
    expect(createdAt).toBeLessThanOrEqual(finishedAt)
    const calls = await readFile(log, 'utf8')
    expect(calls).toContain(`--session day-job workspace create --cwd ${worktree} --label ${id}`)
    expect(calls).not.toContain(`--env CODEX_HOME=${config().roots.codex}`)
    expect(calls).toContain(`--session day-job agent start ${id} --kind codex --pane pane-fixture --timeout 30000 -- --approve-for-me -m gpt-5.3-codex`)
    expect(calls).toContain(`--session day-job agent prompt ${id} Build the ticket`)
    expect(calls).toContain(`--session day-job agent send-keys ${id} ctrl+c`)
    expect(calls).toContain(`--session day-job agent prompt ${id} Proceed with the review notes`)
  })
})
