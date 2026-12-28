import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir, userInfo } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { expect, test } from 'vitest'
import { instant, paneId, taskId } from '@positronic/deciding'
import { scratchDaemon } from '../../daemon/test/support/scratch-daemon.js'
import { questions, writeConfig } from '../src/install-config.js'
import { shellQuote } from '../src/chat.js'

const exec = promisify(execFile)
const bin = fileURLToPath(new URL('../src/bin.ts', import.meta.url))
const holder = fileURLToPath(new URL('./fixtures/run-end/claim-holder.ts', import.meta.url))
const run = 'settling-run'

async function copySettlingLog(destination: string): Promise<void> {
  const source = await scratchDaemon(run)
  try {
    await source.add({ id: 'sample-task', budget: 1, minutes: 60, lock: null, cwd: source.folder, brief: 'Sample task', agent: { kind: 'claude' } })
    await source.session.readInputs()
    await source.session.nextDecision()
    await source.session.nextDecision()
    await source.session.log.append({
      kind: 'task.started', task: taskId('sample-task'), pane: paneId('w1:p1'),
      at: instant(source.clock()), origin: { kind: 'schedule' }, causedBy: null,
    })
    await source.session.log.append({
      kind: 'run.stopped', at: instant(source.clock()), origin: { kind: 'human', via: 'cli' }, causedBy: null,
    })
    expect((await source.session.nextDecision()).phase).toBe('settling')
    await copyFile(join(source.scratch, 'state', 'positronic', 'nova', 'runs', run, 'log.jsonl'), destination)
  } finally {
    await source.close()
  }
}

async function withLiveClaim(env: NodeJS.ProcessEnv, check: () => Promise<void>): Promise<void> {
  const child = spawn(process.execPath, ['--import', 'tsx', holder, 'run-end-test', run], {
    env, stdio: ['ignore', 'pipe', 'inherit'],
  })
  const exited = once(child, 'exit')
  try {
    await Promise.race([
      once(child.stdout, 'data'),
      exited.then(() => { throw new Error('Claim holder exited before becoming ready') }),
    ])
    await check()
  } finally {
    child.kill('SIGKILL')
    await exited
  }
}

test('run end refuses a live claim, then recovers its copied settling log when the holder dies', async () => {
  const home = await mkdtemp(join(tmpdir(), 'positronic-run-end-'))
  try {
    const tools = join(home, 'bin')
    const state = join(home, 'state')
    const directory = join(state, 'positronic', 'run-end-test', 'runs', run)
    await mkdir(tools)
    await mkdir(directory, { recursive: true })
    for (const tool of ['systemctl', 'herdr', 'loginctl', 'launchctl']) {
      await writeFile(join(tools, tool), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    }
    const env = { ...process.env, HOME: home, XDG_STATE_HOME: state, XDG_CONFIG_HOME: join(home, 'config'),
      XDG_DATA_HOME: join(home, 'data'), XDG_RUNTIME_DIR: join(home, 'runtime'), PATH: `${tools}${delimiter}${process.env.PATH ?? ''}` }
    const answers = ['run-end-test', home, 'codex', '', '']
    const config = await questions(async () => answers.shift()!, home)
    config.runtime = join(home, 'configured release')
    await writeFile(config.runtime, `#!/bin/sh\nexec ${shellQuote(process.execPath)} --import tsx ${shellQuote(bin)} "$@"\n`, { mode: 0o755 })
    await writeConfig(config)
    const logPath = join(directory, 'log.jsonl')
    await copySettlingLog(logPath)
    const cli = (...args: string[]) => exec(process.execPath, ['--import', 'tsx', bin, ...args, '--folder', home], { env })
    const end = (...args: string[]) => cli('run', 'end', run, ...args)
    const before = await readFile(logPath, 'utf8')

    expect((await cli('status')).stdout).toContain('never ended and no daemon holds it: ' + run)
    await withLiveClaim(env, async () => {
      expect((await cli('status')).stdout).toContain('settling on night')
      const refused = await end().then(() => '', (error: { stderr: string }) => error.stderr)
      const repair = refused.split('stop it with ')[1]?.trim()
      expect(repair).toBe(`'${config.runtime}' stop --run '${run}' --instance '${config.name}'`)
      const { stdout } = await exec('/bin/sh', ['-c', repair!], { env })
      expect(JSON.parse(await readFile(stdout.trim(), 'utf8'))).toMatchObject({ kind: 'control', verb: 'stop', runId: run })
      expect(await readFile(logPath, 'utf8')).toBe(before)
    })
    await expect(exec(process.execPath, ['--import', 'tsx', bin, 'run', 'end', run, '--folder', home, '--why'], { env })).rejects.toThrow(/usage: positronic run end/)
    expect(await readFile(logPath, 'utf8')).toBe(before)

    expect((await end('--why', 'daemon died')).stdout).toContain('ended as crashed: daemon died')
    const after = await readFile(logPath, 'utf8')
    expect(after.startsWith(before)).toBe(true)
    const appended = after.slice(before.length).trim().split('\n').map(line => JSON.parse(line) as unknown)
    const origin = { kind: 'human', via: 'cli', operator: userInfo().username }
    expect(appended).toEqual([
      expect.objectContaining({ kind: 'task.abandoned', task: 'sample-task', why: 'agent-crashed', origin }),
      expect.objectContaining({ kind: 'run.ended', outcome: 'crashed', origin }),
    ])
    expect((await cli('status')).stdout).toMatch(/^No run;/)
    expect(JSON.parse((await cli('status', '--json')).stdout)).toMatchObject({
      version: 2, run: { id: run, phase: 'idle', lane: 'night' },
    })
    await expect(end()).rejects.toThrow(/already ended/)
    expect(await readFile(logPath, 'utf8')).toBe(after)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}, 20_000)
