import { spawn } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { expect, it } from 'vitest'

import { questions, writeConfig } from '../../cli/src/install-config.js'

const fakeHerdr = String.raw`import { appendFile, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const args = process.argv.slice(2)
const command = args[0] === '--session' ? args.slice(2) : args
const root = process.env['POSITRONIC_FAKE_HERDR_ROOT']
if (root === undefined) throw new Error('fake Herdr root is missing')
const mapPath = join(root, 'workspaces.json')
const map = await readFile(mapPath, 'utf8').then((text) => JSON.parse(text) as { names: string[] })
  .catch(() => ({ names: [] as string[] }))
const valueAfter = (name: string): string => {
  const value = command[command.indexOf(name) + 1]
  if (value === undefined) throw new Error('missing ' + name)
  return value
}
const json = (value: unknown) => process.stdout.write(JSON.stringify(value))

if (command[0] === 'workspace' && command[1] === 'create') {
  const name = valueAfter('--label')
  map.names.push(name)
  await writeFile(mapPath, JSON.stringify(map))
  json({ result: { root_pane: { pane_id: 'fake:' + name }, workspace: { workspace_id: 'workspace:' + name } } })
} else if (command[0] === 'agent' && command[1] === 'start') {
  json({ result: { started: true } })
} else if (command[0] === 'agent' && command[1] === 'get') {
  json({ result: { agent: { name: 'nova', agent_status: 'idle' } } })
} else if (command[0] === 'agent' && command[1] === 'list') {
  json({ result: { agents: map.names.map((name) => ({ name, pane_id: 'fake:' + name })) } })
} else if (command[0] === 'agent' && command[1] === 'prompt') {
  json({ result: { accepted: true } })
} else if (command[0] === 'pane' && command[1] === 'list') {
  json({ result: { panes: map.names.map((name) => ({ pane_id: 'fake:' + name })) } })
} else if (command[0] === 'pane' && command[1] === 'read') {
  const readsPath = process.env['POSITRONIC_FAKE_HERDR_READS']
  if (readsPath === undefined) throw new Error('fake Herdr read counter path is missing')
  await appendFile(readsPath, 'read\n')
  json({ result: { text: 'Still busy: retry the same command' } })
} else {
  throw new Error('unexpected fake Herdr call: ' + command.join(' '))
}
`

it('records task.stuck after the expected busy-pane read count through the daemon entry point', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-daemon-stuck-live-'))
  const home = join(scratch, 'home')
  const folder = join(scratch, 'instance')
  const state = join(scratch, 'state')
  const fakeBin = join(scratch, 'bin')
  const herdrData = join(scratch, 'herdr')
  const paneReads = join(herdrData, 'pane-reads.txt')
  const run = 'stuck-live-run'
  const control = join(state, 'positronic', 'nova', 'control')
  const log = join(state, 'positronic', 'nova', 'runs', run, 'log.jsonl')
  await Promise.all([mkdir(home), mkdir(folder), mkdir(fakeBin), mkdir(herdrData), mkdir(control, { recursive: true })])
  const helper = join(scratch, 'fake-herdr.ts')
  await writeFile(helper, fakeHerdr)
  const executable = join(fakeBin, 'herdr')
  await writeFile(executable, `#!/bin/sh\nexec node --experimental-strip-types "${helper}" "$@"\n`)
  await chmod(executable, 0o755)
  const answers = ['nova', folder, 'codex', '', '']
  const config = await questions(async () => answers.shift()!, home)
  config.lanes.push({ name: 'night', at: '23:00', until: '08:00', on: true })
  await writeConfig(config)
  await writeFile(join(control, '001-queue-edit.json'), JSON.stringify({
    kind: 'add',
    runId: run,
    task: { id: 'busy-row', budget: 1, minutes: 1, lock: null, cwd: folder, brief: 'Repeat the same busy action.' },
    origin: { kind: 'human', via: 'cli' },
  }))

  const child = spawn(process.execPath, [
    '--import', 'tsx',
    fileURLToPath(new URL('../src/bin.ts', import.meta.url)),
    '--config', folder, '--lane', 'night', '--run', run,
  ], {
    env: {
      ...process.env,
      HOME: home,
      PATH: `${fakeBin}:${process.env['PATH'] ?? ''}`,
      XDG_STATE_HOME: state,
      POSITRONIC_FAKE_HERDR_ROOT: herdrData,
      POSITRONIC_FAKE_HERDR_READS: paneReads,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  let stderr = ''
  child.stderr?.setEncoding('utf8')
  child.stderr?.on('data', (chunk: string) => { stderr += chunk })
  const waitForExit = (timeoutMs: number) => new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Daemon did not exit within ${timeoutMs}ms`)), timeoutMs)
    child.once('exit', () => { clearTimeout(timeout); resolve() })
  })
  try {
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve)
      child.once('error', reject)
    })
    let events: Array<{ kind: string; task?: string }> = []
    let reads = 0
    while (child.exitCode === null) {
      const text = await readFile(log, 'utf8').catch(() => '')
      events = text.split('\n').filter(Boolean).map((line) => JSON.parse(line) as { kind: string; task?: string })
      reads = (await readFile(paneReads, 'utf8').catch(() => '')).split('\n').filter(Boolean).length
      if (events.some((event) => event.kind === 'task.stuck')) break
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    expect(events.map((event) => event.kind)).toContain('task.started')
    // One read before the brief goes in (FM-PM-02), then one for each of the 13 looks supervision
    // takes. Counting the seats reads no screen.
    expect(reads).toBe(14)
    expect(events.find((event) => event.kind === 'task.stuck')?.task, stderr).toBe('busy-row')
    const exit = waitForExit(5_000)
    child.kill('SIGTERM')
    await exit
    expect(child.exitCode).toBe(3)
  } finally {
    if (child.exitCode === null) {
      child.kill('SIGKILL')
      await waitForExit(5_000)
    }
    await rm(scratch, { recursive: true, force: true })
  }
}, 120_000)
