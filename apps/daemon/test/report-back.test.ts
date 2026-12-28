import { describe, expect, it, vi } from 'vitest'
import { chmod, mkdtemp, mkdir, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { machineLocks } from '../../../packages/locks/src/index.js'
import * as recordFiles from '../../../packages/runtime/src/files.js'
import { chatReportsDir, herdrChatReportBack, reportRunToChat } from '../src/report-back.js'
import { boot } from '../src/main.js'
import { questions, writeConfig } from '../../cli/src/install-config.js'
import { paneId, ruleId, taskId } from '../../../packages/deciding/src/index.js'

describe('run-origin report-back', () => {
  it.each(['running', 'done'] as const)('does not send a %s run record to chat', async (status) => {
    const delivered: string[] = []
    const resolver = { resolve: () => 'chat-pane-current' }

    await expect(reportRunToChat({
      origin: 'run', status, instance: 'nova', body: 'Run report', resolver,
      deliver: async (pane) => { delivered.push(pane) },
    })).resolves.toBe(false)

    expect(delivered).toEqual([])
  })

  it('resolves the current chat pane when a run record stops blocked', async () => {
    const delivered: Array<{ pane: string; body: string }> = []
    let currentChatPane: string | null = null
    const resolver = { resolve: () => currentChatPane }
    currentChatPane = 'chat-pane-after-rename'

    await expect(reportRunToChat({
      origin: 'run', status: 'blocked', instance: 'nova', body: 'Task is blocked', resolver,
      deliver: async (pane, body) => { delivered.push({ pane, body }) },
    })).resolves.toBe(true)

    expect(delivered).toEqual([{ pane: 'chat-pane-after-rename', body: 'Task is blocked' }])
  })

  it('reports only blocked run faults through the daemon session', async () => {
    const scratch = await mkdtemp(join(tmpdir(), 'positronic-daemon-report-back-'))
    const fixture = await makeReportSession(scratch)
    try {
      await fixture.session.reportBlocked()

      const blocked = await fixture.session.log.append({
        kind: 'fault.raised', at: fixture.session.now,
        fault: { kind: 'agent-blocked', agent: 'task-a', detail: 'waiting for permission', dialog: 'Allow access?' },
      })
      await fixture.session.readInputs()
      await fixture.session.reportBlocked()
      expect(fixture.delivered).toEqual([])
      await fixture.session.log.append({
        kind: 'phase.entered', at: fixture.session.now, from: 'idle', phase: 'escalating',
        origin: { kind: 'core', rule: ruleId('daemon-finish-work') }, causedBy: blocked.id,
      })
      await fixture.session.readInputs()
      for (let index = 0; index < 60; index += 1) {
        await fixture.session.log.append({
          kind: 'run.grounded', at: fixture.session.now, origin: { kind: 'human', via: 'cli' }, causedBy: blocked.id,
        })
      }
      await fixture.session.readInputs()
      fixture.setChatPane('chat-pane-after-rename')
      fixture.failNextDelivery()
      await fixture.session.reportBlocked()
      expect(fixture.delivered).toEqual([])
      await fixture.session.reportBlocked()
      await fixture.session.reportBlocked()

      expect(fixture.delivered).toEqual([{
        pane: 'chat-pane-after-rename',
        body: 'Run report-back-run stopped on blocked task task-a.\n\nAllow access?',
      }])
      await fixture.session.close()
      await expectNoDuplicateAfterRestart(fixture.folder, fixture.home, fixture.state, 'chat-pane-after-rename', fixture.delivered)
    } finally {
      await fixture.session.close()
      await rm(scratch, { recursive: true, force: true })
    }
  })

})

describe('spawned daemon report-back', () => {
  it('starts a missing chat before delivering the blocked report', async () => {
    const fixture = await startLiveReportBackDaemon(true)
    try {
      const reports = await waitForReport(fixture.reportLog, 'blocked task task-a')
      expect(reports.match(/agent start nova --kind codex/g)).toHaveLength(1)
      expect(reports).toMatch(/agent start nova.*\n.*agent prompt nova.*blocked task task-a/)
      const log = await readFile(join(fixture.scratch, 'state', 'positronic', 'nova', 'runs', 'live-report-back', 'log.jsonl'), 'utf8')
      expect(log).toContain('"kind":"chat.recovery"')
    } finally {
      await stopLiveDaemon(fixture.child, fixture.scratch)
    }
  }, 20_000)

  it('delivers a blocked sentinel report through the real daemon entry point and wall-clock poll', async () => {
    const fixture = await startLiveReportBackDaemon()
    try {
      // The lane's wake reaches the run pane first; wait for the blocked report itself.
      const reports = await waitForReport(fixture.reportLog, 'blocked task task-a')
      expect(reports).toContain('agent prompt nova')
      expect(reports).toContain('blocked task task-a')
    } finally {
      await stopLiveDaemon(fixture.child, fixture.scratch)
    }
  }, 20_000)
})

async function chat() {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-chat-reports-'))
  const answers = ['nova', scratch, 'codex', '', '']
  const config = await questions(async () => answers.shift()!, scratch)
  const dir = chatReportsDir(join(scratch, 'state')), sent: string[] = []
  const pane = { status: 'working', refuses: false }
  /** What a daemon started now would hold: the folder on disk, and nothing in memory. */
  const daemon = () => herdrChatReportBack(config, dir, (_program, args) => {
    if (args.includes('get')) return JSON.stringify({ result: { agent: { agent_status: pane.status } } })
    if (pane.refuses) throw new Error('pane refused')
    sent.push(args.at(-1)!)
    return '{}'
  })
  return { daemon, dir, sent, pane, remove: () => rm(scratch, { recursive: true, force: true }) }
}

describe('reports to a busy chat', () => {
  it('waits on disk and goes out once, in order, from the daemon that finds the chat free', async () => {
    const { daemon, sent, pane, remove } = await chat()
    try {
      const first = daemon()
      await first.deliver('nova', 'one', 'run-2')
      await first.deliver('nova', 'one', 'run-2')
      await new Promise((resolve) => setTimeout(resolve, 5))
      await first.deliver('nova', 'two', 'run-1')
      await daemon().flush()
      expect(sent).toEqual([])
      expect(await daemon().isWaiting('run-2')).toBe(true)

      pane.status = 'idle'
      await Promise.all([daemon().flush(), daemon().flush()])
      await daemon().deliver('nova', 'one', 'run-2')
      expect(sent).toEqual(['one', 'two'])
      expect(await daemon().isSent('run-2')).toBe(true)
      expect(await daemon().isWaiting('run-2')).toBe(false)
    } finally { await remove() }
  })

  it('does not recreate a queued report when delivery races a flush', async () => {
    const { daemon, sent, pane, remove } = await chat()
    const readText = recordFiles.readText
    const intercepted = vi.spyOn(recordFiles, 'readText')
    let sentByRacer: string[] | undefined
    try {
      await daemon().deliver('nova', 'one', 'run-1')
      pane.status = 'idle'
      let raced = false
      // The look for the queued file comes after deliver found no receipt and before it would create one.
      intercepted.mockImplementation(async (path) => {
        if (!raced && path.endsWith(join('waiting', 'run-1.json'))) {
          raced = true
          await daemon().flush()
          sentByRacer = [...sent]
        }
        return readText(path)
      })
      await daemon().deliver('nova', 'one', 'run-1')
      // The other daemon ran, and the queue lock made it leave the report alone.
      expect(sentByRacer).toEqual([])
      expect(sent).toEqual(['one'])
    } finally {
      intercepted.mockRestore()
      await remove()
    }
  })

  it('sends the readable reports past one that cannot be read', async () => {
    const { daemon, dir, sent, pane, remove } = await chat()
    try {
      await daemon().deliver('nova', 'one', 'run-1')
      // Reading a folder fails for every user, as reading a file without permission does for most.
      await mkdir(join(dir, 'waiting', 'locked.json'))
      pane.status = 'idle'
      await expect(daemon().flush()).rejects.toMatchObject({ name: 'RecordUnreadable' })
      expect(sent).toEqual(['one'])
      expect(await daemon().isSent('run-1')).toBe(true)
      // Another report's damage does not fail a delivery that went out.
      await daemon().deliver('nova', 'two', 'run-2')
      expect(sent).toEqual(['one', 'two'])
      expect(await readdir(join(dir, 'waiting'))).toEqual(['locked.json'])
    } finally { await remove() }
  })

  it('reports an unreadable file even when another daemon holds the delivery lock', async () => {
    const { daemon, dir, sent, remove } = await chat()
    try {
      await daemon().deliver('nova', 'one', 'run-1')
      await mkdir(join(dir, 'waiting', 'locked.json'))
      const locks = machineLocks({ root: join(dir, 'locks'), instance: 'nova' })
      const claim = await locks.acquire({ kind: 'resource', resource: 'chat-reports' })
      if (claim.kind !== 'held') throw new Error('could not hold the report queue')
      try {
        await expect(daemon().flush()).rejects.toMatchObject({ name: 'RecordUnreadable' })
        expect(sent).toEqual([])
      } finally {
        await claim.lock.release()
      }
    } finally { await remove() }
  })

  it('keeps a report the pane refused, and leaves a file that is no report alone', async () => {
    const { daemon, dir, sent, pane, remove } = await chat()
    try {
      pane.status = 'idle'
      pane.refuses = true
      await expect(daemon().deliver('nova', 'one', 'run-1')).rejects.toThrow('pane refused')
      await writeFile(join(dir, 'waiting', 'junk.json'), '{ broken')
      pane.refuses = false
      await daemon().flush()
      expect(sent).toEqual(['one'])
      expect(await readdir(join(dir, 'waiting'))).toEqual(['junk.json'])
    } finally { await remove() }
  })
})

describe('escalation report-back', () => {
  it('tells chat once when a run escalates on a fault whose retries are spent', async () => {
    const scratch = await mkdtemp(join(tmpdir(), 'positronic-daemon-report-escalation-'))
    const fixture = await makeReportSession(scratch)
    try {
      const fault = await fixture.session.log.append({
        kind: 'fault.raised', at: fixture.session.now,
        fault: { kind: 'harness-unreachable', detail: 'agy pane is unreadable' },
      })
      await fixture.session.readInputs()
      await fixture.session.reportBlocked()
      // Raised but still retrying: nothing to tell yet.
      expect(fixture.delivered).toEqual([])
      await fixture.session.log.append({
        kind: 'phase.entered', at: fixture.session.now, from: 'recovering', phase: 'escalating',
        origin: { kind: 'core', rule: ruleId('daemon-finish-work') }, causedBy: fault.id,
      })
      await fixture.session.readInputs()
      fixture.setChatPane('chat-pane')
      await fixture.session.reportBlocked()
      await fixture.session.reportBlocked()

      expect(fixture.delivered).toEqual([{
        pane: 'chat-pane',
        body: 'Run report-back-run is escalating on harness-unreachable: agy pane is unreadable.\n\nIts retries are spent, so it will not try again on its own.',
      }])
      await fixture.session.close()
      await expectNoDuplicateAfterRestart(fixture.folder, fixture.home, fixture.state, 'chat-pane', fixture.delivered)
    } finally {
      await fixture.session.close()
      await rm(scratch, { recursive: true, force: true })
    }
  })
})

describe('escalation reaches the run pane', () => {
  it('asks the run pane about a harness fault whose retries are spent, once, with an answer path', async () => {
    const scratch = await mkdtemp(join(tmpdir(), 'positronic-daemon-escalation-ask-'))
    const prompts: Array<{ name: string; body: string }> = []
    const fixture = await makeReportSession(scratch, async (name, body) => { prompts.push({ name, body }) })
    try {
      const fault = await fixture.session.log.append({
        kind: 'fault.raised', at: fixture.session.now,
        fault: { kind: 'harness-unreachable', detail: 'agy pane is unreadable' },
      })
      await fixture.session.log.append({
        kind: 'phase.entered', at: fixture.session.now, from: 'recovering', phase: 'escalating',
        origin: { kind: 'core', rule: ruleId('daemon-finish-work') }, causedBy: fault.id,
      })
      for (let tick = 0; tick < 2; tick += 1) {
        await fixture.session.readInputs()
        await fixture.session.dispatch(await fixture.session.nextDecision())
      }

      const events = await fixture.session.log.events()
      const escalated = events.filter((event) => event.kind === 'fault.escalated')
      expect(escalated).toHaveLength(1)
      expect(escalated[0]).toMatchObject({ prompt: 'recover-unknown-state', causedBy: fault.id })
      // The lane's own start prompt goes first; the escalation's question is the only other one.
      const asked = prompts.filter((prompt) => prompt.body.includes('in escalating'))
      expect(asked.map((prompt) => prompt.name)).toEqual(['nova-runner'])
      expect(asked[0]?.body).toContain('harness-unreachable: agy pane is unreadable')
      expect(asked[0]?.body).toContain(String(escalated[0]?.id))
      expect(events.filter((event) => event.kind === 'prompt.sent' && event.prompt === 'recover-unknown-state')).toMatchObject([
        { prompt: 'recover-unknown-state', to: 'nova-runner', causedBy: escalated[0]?.id },
      ])
    } finally {
      await fixture.session.close()
      await rm(scratch, { recursive: true, force: true })
    }
  })
})

async function makeReportSession(scratch: string, sendPrompt?: (name: string, prompt: string) => Promise<void>) {
  const home = join(scratch, 'home')
  const folder = join(scratch, 'instance')
  const state = join(scratch, 'state')
  await Promise.all([mkdir(home), mkdir(folder)])
  const answers = ['nova', folder, 'codex', '', '']
  const config = await questions(async () => answers.shift()!, home)
  config.lanes.push({ name: 'night', at: '23:00', until: '08:00', on: true })
  await writeConfig(config)
  const delivered: Array<{ pane: string; body: string }> = []
  let currentChatPane: string | null = null
  let failNextDelivery = false
  const session = await boot(
    ['--config', folder, '--lane', 'night', '--run', 'report-back-run'],
    { ...process.env, HOME: home, XDG_STATE_HOME: state },
    {
      ...(sendPrompt === undefined ? {} : { sendPrompt }),
      reportBack: {
        resolver: { resolve: () => currentChatPane },
        deliver: async (pane, body) => {
          if (failNextDelivery) {
            failNextDelivery = false
            throw new Error('temporary prompt failure')
          }
          delivered.push({ pane, body })
        },
      },
    },
  )
  return {
    session, delivered, folder, home, state,
    setChatPane: (pane: string | null) => { currentChatPane = pane },
    failNextDelivery: () => { failNextDelivery = true },
  }
}

async function expectNoDuplicateAfterRestart(
  folder: string,
  home: string,
  state: string,
  chatPane: string | null,
  delivered: Array<{ pane: string; body: string }>,
): Promise<void> {
  const reopened = await boot(
    ['--config', folder, '--lane', 'night', '--run', 'report-back-run'],
    { ...process.env, HOME: home, XDG_STATE_HOME: state },
    { reportBack: { resolver: { resolve: () => chatPane }, deliver: async (pane, body) => { delivered.push({ pane, body }) } } },
  )
  await reopened.reportBlocked()
  await reopened.close()
  expect(delivered).toHaveLength(1)
}

type LiveDaemonFixture = { readonly scratch: string; readonly reportLog: string; readonly child: ReturnType<typeof spawn> }

async function startLiveReportBackDaemon(missing = false): Promise<LiveDaemonFixture> {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-daemon-live-report-back-'))
  const home = join(scratch, 'home')
  const folder = join(scratch, 'instance')
  const state = join(scratch, 'state')
  const bin = join(scratch, 'bin')
  const reportLog = join(scratch, 'reports.log')
  const run = 'live-report-back'
  const task = 'task-a'
  const instanceState = join(state, 'positronic', 'nova')
  const control = join(instanceState, 'control')
  const sentinel = join(instanceState, 'sentinels', `${task}.json`)
  await Promise.all([mkdir(home), mkdir(folder), mkdir(bin), mkdir(control, { recursive: true })])
  const answers = ['nova', folder, 'codex', '', '']
  const config = await questions(async () => answers.shift()!, home)
  config.lanes.push({ name: 'night', at: '23:00', until: '08:00', on: true })
  await writeConfig(config)
  await writeLiveHerdr(bin)
  await prepareLiveTask({ folder, home, state, control, instanceState, sentinel, run, task })
  const child = spawn(process.execPath, [
    '--import', 'tsx',
    fileURLToPath(new URL('../src/bin.ts', import.meta.url)),
    '--config', folder, '--lane', 'night', '--run', run,
  ], {
    cwd: process.cwd(),
    env: { ...process.env, HOME: home, XDG_STATE_HOME: state, PATH: `${bin}:${process.env['PATH'] ?? ''}`, REPORT_LOG: reportLog, MISSING: missing ? 'yes' : 'no' },
    stdio: 'ignore',
  })
  return { scratch, reportLog, child }
}

async function writeLiveHerdr(bin: string): Promise<void> {
  const herdr = join(bin, 'herdr')
  await writeFile(herdr, [
    '#!/bin/sh',
    'case "$*" in',
    '  *"agent list"*) echo \'{"result":{"agents":[]}}\' ;;',
    '  *"workspace list"*) echo \'{"result":{"workspaces":[]}}\' ;;',
    '  *"workspace create"*) echo \'{"result":{"root_pane":{"pane_id":"new"}}}\' ;;',
    '  *"agent start nova "*) echo "$*" >> "$REPORT_LOG"; echo "{}" ;;',
    '  *"agent get nova"*) if [ "$5" = nova ] && [ "$MISSING" = yes ] && [ ! -s "$REPORT_LOG" ]; then exit 1; fi; printf \'%s\\n\' \'{"result":{"agent":{"name":"nova","agent_status":"idle"}}}\' ;;',
    '  *"agent prompt nova "*) printf \'%s\\n\' "$*" >> "$REPORT_LOG"; printf \'%s\\n\' \'{}\' ;;',
    '  *"pane list"*) printf \'%s\\n\' \'{"result":{"panes":[{"pane_id":"pane-task-a"}]}}\' ;;',
    '  *"pane read"*) printf \'%s\\n\' \'{"result":{"text":"Ready"}}\' ;;',
    '  *) printf \'%s\\n\' \'{}\' ;;',
    'esac',
    '',
  ].join('\n'))
  await chmod(herdr, 0o755)
}

async function prepareLiveTask(input: {
  readonly folder: string; readonly home: string; readonly state: string; readonly control: string
  readonly instanceState: string; readonly sentinel: string; readonly run: string; readonly task: string
}): Promise<void> {
  const { folder, home, state, control, instanceState, sentinel, run, task } = input
  await writeFile(join(control, '001-add.json'), JSON.stringify({
    kind: 'add',
    runId: run,
    task: { id: task, budget: 1, minutes: 5, lock: null, cwd: folder, brief: 'Wait for a permission.' },
    origin: { kind: 'human', via: 'cli' },
  }))
  const prepared = await boot(
    ['--config', folder, '--lane', 'night', '--run', run],
    { ...process.env, HOME: home, XDG_STATE_HOME: state },
  )
  await prepared.readInputs()
  await prepared.log.append({
    kind: 'task.started', at: prepared.now, task: taskId(task), pane: paneId('pane-task-a'),
    model: null, effort: null, origin: { kind: 'core', rule: ruleId('daemon-test-start') }, causedBy: null,
  })
  await prepared.log.append({
    kind: 'phase.entered', at: prepared.now, from: 'idle', phase: 'escalating',
    origin: { kind: 'core', rule: ruleId('daemon-finish-work') }, causedBy: null,
  })
  await prepared.close()
  await mkdir(join(instanceState, 'sentinels'), { recursive: true })
  await writeFile(sentinel, JSON.stringify({
    task, finished_at: new Date().toISOString(), elapsed_minutes: 1, status: 'blocked',
    outcome: 'Waiting for permission to continue.', next: null, produced: [],
  }))
  const future = new Date(Date.now() + 2_000)
  await utimes(sentinel, future, future)
}

async function waitForReport(path: string, text: string): Promise<string> {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const reports = await readFile(path, 'utf8').catch(() => '')
    if (reports.includes(text)) return reports
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return ''
}

async function stopLiveDaemon(child: ReturnType<typeof spawn>, scratch: string): Promise<void> {
  const exited = new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Daemon did not exit after shutdown')), 5_000)
    child.once('exit', () => { clearTimeout(timeout); resolve() })
  })
  child.kill('SIGTERM')
  await exited
  await rm(scratch, { recursive: true, force: true })
}
