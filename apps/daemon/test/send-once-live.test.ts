import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { expect, it } from 'vitest'

import { questions, writeConfig } from '../../cli/src/install-config.js'
import { paneId, ruleId, taskId } from '../../../packages/deciding/src/index.js'
import { boot } from '../src/main.js'
import { waitForProgress } from './support/progress-wait.js'

/**
 * A `herdr` that keeps every prompt it takes. When `kill-on` holds text the prompt contains, it
 * keeps the prompt and then SIGKILLs its caller: the pane has it and the daemon never logs it.
 */
const REPORT_WAIT_MS = 12_000

const HERDR = `#!/bin/sh
shift 2
case "$1 $2" in
  "workspace create")
    printf '%s\\n' "$6" >> "$STUB/panes"
    printf '{"result":{"root_pane":{"pane_id":"pane-%s"},"workspace":{"workspace_id":"ws-%s"}}}\\n' "$6" "$6" ;;
  "agent prompt")
    if [ -s "$STUB/kill-before" ] && printf '%s' "$4" | grep -qF -- "$(cat "$STUB/kill-before")"; then
      rm "$STUB/kill-before"
      kill -9 $PPID
      exit 1
    fi
    printf '%s\\036%s\\035' "$3" "$4" >> "$STUB/prompts"
    if [ -s "$STUB/kill-on" ] && printf '%s' "$4" | grep -qF -- "$(cat "$STUB/kill-on")"; then
      rm "$STUB/kill-on"
      kill -9 $PPID
    fi
    echo '{"result":{}}' ;;
  "agent get")
    status=idle
    [ "$3" = nova ] && status=$(cat "$STUB/chat")
    printf '{"result":{"agent":{"agent_status":"%s"}}}\\n' "$status" ;;
  "agent list") echo '{"result":{"agents":[]}}' ;;
  "pane list")
    printf '{"result":{"panes":['
    sep=''
    [ -f "$STUB/panes" ] && while read -r name; do printf '%s{"pane_id":"pane-%s"}' "$sep" "$name"; sep=','; done < "$STUB/panes"
    printf ']}}\\n' ;;
  "pane read") echo '{"result":{"text":"Still busy: retry the same command"}}' ;;
  *) echo '{"result":{}}' ;;
esac
`

async function killable(run: string) {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-send-once-'))
  const [home, folder, state, bin, stub] = ['home', 'instance', 'state', 'bin', 'stub'].map((part) => join(scratch, part)) as [string, string, string, string, string]
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: state, XDG_CONFIG_HOME: join(scratch, 'config'),
    XDG_CACHE_HOME: join(scratch, 'cache'), XDG_DATA_HOME: join(scratch, 'data'), XDG_RUNTIME_DIR: join(scratch, 'runtime'),
    STUB: stub, PATH: `${bin}:${process.env['PATH'] ?? ''}` }
  const instance = join(state, 'positronic', 'nova'), control = join(instance, 'control')
  await Promise.all([home, folder, bin, stub, control].map((path) => mkdir(path, { recursive: true })))
  await writeFile(join(bin, 'herdr'), HERDR)
  await chmod(join(bin, 'herdr'), 0o755)
  await Promise.all(['gh', 'systemctl', 'launchctl'].map(name => writeFile(join(bin, name), '#!/bin/sh\nexit 1\n', { mode: 0o755 })))
  await writeFile(join(stub, 'chat'), 'idle')
  const answers = ['nova', folder, 'codex', '', '']
  const config = await questions(async () => answers.shift()!, home)
  config.lanes.push({ name: 'night', at: '23:00', until: '08:00', on: true })
  await writeConfig(config)
  const log = join(instance, 'runs', run, 'log.jsonl')
  let child: ChildProcess | undefined
  let stderr = ''
  const events = async () => (await readFile(log, 'utf8').catch(() => '')).split('\n').slice(0, -1)
    .map((line) => JSON.parse(line) as Record<string, unknown> & { readonly kind: string })
  const prompts = async () => (await readFile(join(stub, 'prompts'), 'utf8').catch(() => '')).split('\x1d').slice(0, -1)
    .map((entry) => { const [to, text] = entry.split('\x1e'); return { to: to!, text: text! } })
  return {
    instance, events, prompts,
    control: (name: string, body: object) => writeFile(join(control, name), JSON.stringify({ runId: run, origin: { kind: 'human', via: 'cli' }, ...body })),
    folder, stub,
    /** The run opened in this process, with no terminal behind it. */
    boot: () => boot(['--config', folder, '--lane', 'night', '--run', run], env, { sendPrompt: async () => undefined }),
    chat: (status: 'idle' | 'working') => writeFile(join(stub, 'chat'), status),
    /** Starts the daemon as it is started for real. With `killOn`, it dies as its prompt with that text lands. */
    async start(killOn?: string, named = run): Promise<void> {
      if (killOn !== undefined) await writeFile(join(stub, 'kill-on'), killOn)
      stderr = ''
      child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('../src/bin.ts', import.meta.url)),
        '--config', folder, '--lane', 'night', '--run', named,
      ], { env, stdio: ['ignore', 'ignore', 'pipe'] })
      child.stderr?.setEncoding('utf8').on('data', (text: string) => { stderr = (stderr + text).slice(-4096) })
    },
    until: <T>(read: () => Promise<T>, ready: (value: T) => boolean, what: string) =>
      waitForProgress(child!, read, ready, [log, join(stub, 'prompts')], what),
    untilReport: <T>(read: () => Promise<T>, ready: (value: T) => boolean, what: string) =>
      waitForProgress(child!, read, ready, [], what, REPORT_WAIT_MS).catch((error: unknown) => {
        throw new Error(`${String(error)}${stderr ? `\nDaemon stderr:\n${stderr}` : ''}`, { cause: error })
      }),
    async died(what: string, limit = 90_000): Promise<void> {
      const running = child!
      if (running.signalCode === null && running.exitCode === null) {
        await once(running, 'exit', { signal: AbortSignal.timeout(limit) }).catch((error: unknown) => {
          throw new Error(`Daemon did not hit the crash point within ${limit}ms while waiting for ${what}\n${stderr}`, { cause: error })
        })
      }
      expect(running.signalCode, `Daemon exit ${running.exitCode} while waiting for ${what}`).toBe('SIGKILL')
    },
    async kill(): Promise<void> {
      if (child === undefined || child.exitCode !== null || child.signalCode !== null) return
      const exited = new Promise((resolve) => child!.once('exit', resolve))
      child.kill('SIGKILL')
      await exited
    },
    remove: () => rm(scratch, { recursive: true, force: true }),
  }
}

it('puts each prompt once when the daemon is killed as the prompt lands', async () => {
  const daemon = await killable('send-once')
  try {
    await daemon.control('001-add.json', {
      kind: 'add', task: { id: 'busy-row', budget: 1, minutes: 5, lock: null, cwd: daemon.folder, brief: 'Repeat the same busy action.' },
    })
    // The lane's own wake, a task's brief, then the first supervision prompt: each lands and the daemon dies there.
    for (const text of ['send-once', 'Repeat the same busy action.', 'Report your current status']) {
      await daemon.start(text)
      await daemon.died(text)
    }
    await daemon.start()
    // Supervision goes on from where it stood: the next prompt is the second stage, not the first again.
    const prompts = await daemon.until(daemon.prompts, (all) => all.some(({ text }) => text.includes('Change your approach')), 'the second stage')

    const count = (to: string, text: string) => prompts.filter((prompt) => prompt.to === to && prompt.text.includes(text)).length
    expect(prompts.filter(({ to }) => to === 'nova-runner')).toHaveLength(1)
    expect(count('busy-row', 'Repeat the same busy action.')).toBe(1)
    expect(count('busy-row', 'Report your current status')).toBe(1)
    const events = await daemon.events()
    expect(events.filter((event) => event.kind === 'prompt.sent' && event['assumed'] === true).map((event) => event['prompt']))
      .toEqual([expect.stringMatching(/-wake$/), 'task-brief', 'status-check'])
  } finally {
    await daemon.kill()
    await daemon.remove()
  }
}, 240_000)

/** A run whose one task stopped blocked while the person was typing in the chat, its daemon killed as the report waited. */
async function killedWithAReportWaiting(run: string) {
  const daemon = await killable(run)
  try {
    // The report's draft is written in this folder first. Counting it as the report would kill the daemon
    // before the report is queued, and leave the draft behind.
    const waiting = async () => (await readdir(join(daemon.instance, 'chat-reports', 'waiting')).catch(() => []))
      .filter((name) => name.endsWith('.json'))
    await daemon.chat('working')
    await daemon.control('001-add.json', {
      kind: 'add', task: { id: 'row-a', budget: 1, minutes: 5, lock: null, cwd: daemon.folder, brief: 'Wait for a permission.' },
    })
    // The run up to its escalation, whose retries take minutes. The spawned daemon opens it from there.
    const prepared = await daemon.boot()
    try {
      await prepared.readInputs()
      const origin = { kind: 'core', rule: ruleId('daemon-test-start') } as const
      await prepared.log.append({
        kind: 'task.started', at: prepared.now, task: taskId('row-a'), pane: paneId('pane-row-a'), model: null, effort: null, origin, causedBy: null,
      })
      await prepared.log.append({ kind: 'phase.entered', at: prepared.now, from: 'idle', phase: 'escalating', origin, causedBy: null })
    } finally { await prepared.close() }
    await writeFile(join(daemon.stub, 'panes'), 'row-a\n')
    await mkdir(join(daemon.instance, 'sentinels'), { recursive: true })
    await writeFile(join(daemon.instance, 'sentinels', 'row-a.json'), JSON.stringify({
      task: 'row-a', finished_at: new Date().toISOString(), elapsed_minutes: 1, status: 'blocked',
      outcome: 'Waiting for permission to continue.', next: null, produced: [],
    }))
    await utimes(join(daemon.instance, 'sentinels', 'row-a.json'), new Date(Date.now() + 2_000), new Date(Date.now() + 2_000))
    await daemon.start()
    await daemon.untilReport(waiting, (files) => files.length === 1, 'the report to wait for the chat')
    await daemon.kill()
    const reports = async () => (await daemon.prompts()).filter(({ to }) => to === 'nova')
    expect(await reports()).toEqual([])
    await daemon.chat('idle')
    const acknowledged = async () => ({
      receipt: await readFile(join(daemon.instance, 'report-back-receipts', `${run}.json`), 'utf8').catch(() => ''),
      waiting: await waiting(),
    })
    const untilFiled = () => daemon.untilReport(acknowledged, ({ receipt, waiting }) => receipt !== '' && waiting.length === 0,
      'the report to be acknowledged and leave the waiting queue')
    return { ...daemon, reports, waiting, untilFiled }
  } catch (error) {
    await daemon.kill()
    await daemon.remove()
    throw error
  }
}

it('replays a waiting report when the daemon is killed after it lands without acknowledgement', async () => {
  const daemon = await killedWithAReportWaiting('report-once')
  try {
    await daemon.start('blocked task row-a')
    await daemon.died('the waiting report to reach the chat', REPORT_WAIT_MS)
    expect(await daemon.reports()).toHaveLength(1)
    await daemon.start()
    await daemon.untilFiled()
    const report = { to: 'nova', text: expect.stringContaining('blocked task row-a') as string }
    expect(await daemon.reports()).toEqual([report, report])
    expect(await daemon.waiting()).toEqual([])
  } finally {
    await daemon.kill()
    await daemon.remove()
  }
}, 50_000)

it('delivers a waiting report when the daemon is killed before it lands', async () => {
  const daemon = await killedWithAReportWaiting('report-once')
  try {
    await writeFile(join(daemon.stub, 'kill-before'), 'blocked task row-a')
    await daemon.start()
    await daemon.died('the waiting report to reach the send attempt', REPORT_WAIT_MS)
    expect(await daemon.reports()).toEqual([])
    await daemon.start()
    await daemon.untilFiled()
    expect(await daemon.reports()).toEqual([{ to: 'nova', text: expect.stringContaining('blocked task row-a') as string }])
    expect(await daemon.waiting()).toEqual([])
  } finally {
    await daemon.kill()
    await daemon.remove()
  }
}, 50_000)

it('delivers a report an earlier run left waiting', async () => {
  const daemon = await killedWithAReportWaiting('report-left')
  try {
    await daemon.start(undefined, 'the-next-run')
    // The chat has the prompt before the daemon files the report as sent, so wait for the queue to drain.
    await daemon.untilReport(daemon.waiting, (files) => files.length === 0, 'the delivered report to leave the waiting queue')
    expect(await daemon.reports()).toEqual([{ to: 'nova', text: expect.stringContaining('Run report-left stopped on blocked task row-a') as string }])
  } finally {
    await daemon.kill()
    await daemon.remove()
  }
}, 50_000)
