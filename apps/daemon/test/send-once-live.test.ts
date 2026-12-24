import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { expect, it } from 'vitest'

import { questions, writeConfig } from '../../cli/src/install-config.js'
import { waitForProgress } from './support/progress-wait.js'

/**
 * A `herdr` that keeps every prompt it takes. When `kill-on` holds text the prompt contains, it
 * keeps the prompt and then SIGKILLs its caller: the pane has it and the daemon never logs it.
 */
const HERDR = `#!/bin/sh
shift 2
case "$1 $2" in
  "workspace create")
    printf '%s\\n' "$6" >> "$STUB/panes"
    printf '{"result":{"root_pane":{"pane_id":"pane-%s"},"workspace":{"workspace_id":"ws-%s"}}}\\n' "$6" "$6" ;;
  "agent prompt")
    printf '%s\\036%s\\035' "$3" "$4" >> "$STUB/prompts"
    if [ -s "$STUB/kill-on" ] && printf '%s' "$4" | grep -qF -- "$(cat "$STUB/kill-on")"; then
      rm "$STUB/kill-on"
      kill -9 $PPID
    fi
    echo '{"result":{}}' ;;
  "agent get") printf '{"result":{"agent":{"agent_status":"%s"}}}\\n' "$(cat "$STUB/chat")" ;;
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
  const instance = join(state, 'positronic', 'nova'), control = join(instance, 'control')
  await Promise.all([home, folder, bin, stub, control].map((path) => mkdir(path, { recursive: true })))
  await writeFile(join(bin, 'herdr'), HERDR)
  await chmod(join(bin, 'herdr'), 0o755)
  await writeFile(join(stub, 'chat'), 'idle')
  const answers = ['nova', folder, 'codex', '', '']
  const config = await questions(async () => answers.shift()!, home)
  config.lanes.push({ name: 'night', at: '23:00', until: '08:00', on: true })
  await writeConfig(config)
  const log = join(instance, 'runs', run, 'log.jsonl')
  let child: ChildProcess | undefined
  const events = async () => (await readFile(log, 'utf8').catch(() => '')).split('\n').slice(0, -1)
    .map((line) => JSON.parse(line) as Record<string, unknown> & { readonly kind: string })
  const prompts = async () => (await readFile(join(stub, 'prompts'), 'utf8').catch(() => '')).split('\x1d').slice(0, -1)
    .map((entry) => { const [to, text] = entry.split('\x1e'); return { to: to!, text: text! } })
  return {
    instance, events, prompts,
    control: (name: string, body: object) => writeFile(join(control, name), JSON.stringify({ runId: run, origin: { kind: 'human', via: 'cli' }, ...body })),
    folder,
    chat: (status: 'idle' | 'working') => writeFile(join(stub, 'chat'), status),
    /** Starts the daemon as it is started for real. With `killOn`, it dies as its prompt with that text lands. */
    async start(killOn?: string): Promise<void> {
      if (killOn !== undefined) await writeFile(join(stub, 'kill-on'), killOn)
      child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('../src/bin.ts', import.meta.url)),
        '--config', folder, '--lane', 'night', '--run', run,
      ], { env: { ...process.env, HOME: home, XDG_STATE_HOME: state, STUB: stub, PATH: `${bin}:${process.env['PATH'] ?? ''}` }, stdio: 'ignore' })
    },
    until: <T>(read: () => Promise<T>, ready: (value: T) => boolean, what: string) =>
      waitForProgress(child!, read, ready, [log, join(stub, 'prompts')], what),
    async died(): Promise<void> {
      const signal = child!.signalCode ?? await new Promise((resolve) => child!.once('exit', (_code, by) => { resolve(by) }))
      expect(signal).toBe('SIGKILL')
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
      await daemon.died()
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
