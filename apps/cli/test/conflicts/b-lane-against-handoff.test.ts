/**
 * Conflict row B: lane against handoff (proposal 007, row B).
 * Real entry points only: a row waits in the instance's `queue/night/`, the
 * `positronic` CLI (`apps/cli/src/bin.ts`) hands it off by name, the daemon
 * (`apps/daemon/src/bin.ts`) runs the night lane beside the open handoff, the
 * CLI finishes it with what it spent, and `positronic budgets` reports it.
 *
 * FIXTURE EVIDENCE: Herdr and `gh` are shell stand-ins first on PATH. They
 * record their calls and answer with canned JSON and a canned ready screen, so
 * no harness, session or provider is reached and nothing here says how a paid
 * harness behaves. The clock and the daemon's one-second polling are real.
 */

import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { describe, expect, it } from 'vitest'

import { questions, writeConfig } from '../../src/install-config.js'

const exec = promisify(execFile)
const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url))
const tsx = join(repoRoot, 'node_modules/tsx/dist/cli.mjs')
const cliBin = fileURLToPath(new URL('../../src/bin.ts', import.meta.url))
const daemonBin = fileURLToPath(new URL('../../../daemon/src/bin.ts', import.meta.url))

type Event = Record<string, unknown>

/** Herdr stand-in (fixture): log every call, answer as a ready Codex pane. */
const FAKE_HERDR = [
  '#!/bin/sh',
  'printf "%s\\n" "$*" >> "$POSITRONIC_TEST_HERDR_LOG"',
  'case " $* " in',
  '  *" workspace create "*) printf \'{"result":{"root_pane":{"pane_id":"pane-fixture"},"workspace":{"workspace_id":"workspace-fixture"}}}\\n\' ;;',
  '  *" pane list "*) printf \'{"result":{"panes":[{"pane_id":"pane-fixture"}]}}\\n\' ;;',
  '  *" pane read "*) printf \'• Done reading the brief\\n› Ask Codex to do anything\\n\' ;;',
  '  *" agent list "*) if [ -f "$POSITRONIC_TEST_AGENT" ]; then printf \'{"result":{"agents":[{"name":"owed-row"}]}}\\n\'; else printf \'{"result":{"agents":[]}}\\n\'; fi ;;',
  '  *" agent get "*) printf \'{"result":{"agent":{"agent_status":"working"}}}\\n\' ;;',
  '  *) printf \'{}\\n\' ;;',
  'esac',
  '',
].join('\n')

/** `gh` stand-in (fixture): log and fail, so no run can reach GitHub. */
const FAKE_GH = '#!/bin/sh\nprintf "%s\\n" "$*" >> "$POSITRONIC_TEST_GH_LOG"\nexit 1\n'

const events = async (path: string): Promise<Event[]> =>
  (await readFile(path, 'utf8').catch(() => '')).split('\n').filter(Boolean).map((line) => JSON.parse(line) as Event)

const until = async (path: string, child: ChildProcess, matches: (event: Event) => boolean, timeoutMs = 60_000): Promise<Event[]> => {
  const deadline = Date.now() + timeoutMs
  let seen: Event[] = []
  while (Date.now() < deadline && child.exitCode === null) {
    seen = await events(path)
    if (seen.some(matches)) return seen
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  seen = await events(path)
  if (seen.some(matches)) return seen
  throw new Error(`timed out waiting on the run log; exited=${String(child.exitCode)}; tail=${JSON.stringify(seen.slice(-8))}`)
}

/** A scratch instance `nova` with a night lane, a Git repo to hand off, and the stand-ins first on PATH. */
const scratchInstance = async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-b-handoff-'))
  const home = join(scratch, 'home')
  const folder = join(scratch, 'instance')
  const repo = join(scratch, 'project')
  const bin = join(scratch, 'bin')
  const herdrLog = join(scratch, 'herdr-calls.log')
  const instanceState = join(scratch, 'state', 'positronic', 'nova')
  const agentFile = join(scratch, 'agent-there')
  await Promise.all([home, folder, repo, bin, join(instanceState, 'control')].map((path) => mkdir(path, { recursive: true })))
  const answers = ['nova', folder, 'codex', '', '']
  const config = await questions(async () => answers.shift() ?? '', home)
  config.lanes.push({ name: 'night', at: '23:00', until: '08:00', on: true })
  await writeConfig({ ...config, integrations: [{ name: 'nova-codex', harness: 'codex', modelFamilies: [], configRoots: { codex: join(scratch, 'codex-home') } }] })
  await writeFile(join(bin, 'herdr'), FAKE_HERDR)
  await writeFile(join(bin, 'gh'), FAKE_GH)
  await Promise.all([chmod(join(bin, 'herdr'), 0o755), chmod(join(bin, 'gh'), 0o755)])
  await writeFile(join(repo, 'README.md'), 'handoff fixture repository\n')
  await exec('git', ['init', repo])
  await exec('git', ['-C', repo, 'add', 'README.md'])
  await exec('git', ['-C', repo, '-c', 'user.name=Handoff Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '-m', 'fixture'])
  // No live Herdr, terminal multiplexer, provider, Codex or Positronic variable reaches a child.
  const kept = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(HERDR|TMUX|ZELLIJ|STY$|WEZTERM|KITTY|CLAUDE|CODEX|ANTHROPIC|OPENAI|POSITRONIC|GH_|GITHUB|XDG_)/.test(key)))
  const env = {
    ...kept,
    HOME: home,
    XDG_STATE_HOME: join(scratch, 'state'),
    XDG_CONFIG_HOME: join(scratch, 'config'),
    XDG_DATA_HOME: join(scratch, 'data'),
    XDG_CACHE_HOME: join(scratch, 'cache'),
    XDG_RUNTIME_DIR: join(scratch, 'xdg-runtime'),
    CODEX_HOME: join(scratch, 'codex-home'),
    GIT_CEILING_DIRECTORIES: scratch,
    POSITRONIC_TEST_HERDR_LOG: herdrLog,
    POSITRONIC_TEST_GH_LOG: join(scratch, 'gh-calls.log'),
    POSITRONIC_TEST_AGENT: agentFile,
    PATH: `${bin}:${process.env['PATH'] ?? ''}`,
  }
  const positronic = (...args: string[]) =>
    exec(process.execPath, [tsx, cliBin, ...args, '--folder', folder], { env, timeout: 60_000 })
  const daemon = (run: string): ChildProcess =>
    spawn(process.execPath, ['--import', 'tsx', daemonBin, '--config', folder, '--lane', 'night', '--run', run], {
      cwd: repoRoot, env, stdio: 'ignore',
    })
  return { scratch, folder, repo, herdrLog, agentFile, instanceState, control: join(instanceState, 'control'), positronic, daemon }
}

const ROW = 'owed-row'

/** Queue ROW on the night lane, and hand it off by name. */
const handOffQueuedRow = async (box: Awaited<ReturnType<typeof scratchInstance>>) => {
  await mkdir(join(box.folder, 'queue', 'night'), { recursive: true })
  await writeFile(join(box.folder, 'queue', 'night', 'rows.json'), JSON.stringify([
    { name: ROW, brief: 'The row the handoff takes.', cwd: box.folder, budget_minutes: 5 },
  ]))
  return box.positronic('handoff', box.repo, '--ask', 'Do the queued row', '--harness', 'codex', '--row', ROW)
}

const stopDaemon = async (daemon: ChildProcess | undefined) => {
  if (daemon === undefined || daemon.exitCode !== null || daemon.signalCode !== null) return
  const exited = new Promise((resolve) => daemon.once('exit', resolve))
  daemon.kill('SIGTERM')
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 10_000))])
  if (daemon.exitCode === null && daemon.signalCode === null) daemon.kill('SIGKILL')
}

/** Stop the daemon if it runs, and remove the scratch instance. */
const tidy = async (box: Awaited<ReturnType<typeof scratchInstance>>, daemon: ChildProcess | undefined) => {
  await stopDaemon(daemon)
  await rm(box.scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}

describe('B: a row a handoff takes, against the lane that queued it', () => {
  it('never starts the row, finishes it from the handoff, and reports what the handoff spent', async () => {
    const box = await scratchInstance()
    const run = 'b-handoff-run'
    const runLog = join(box.instanceState, 'runs', run, 'log.jsonl')
    let daemon: ChildProcess | undefined
    try {
      const started = await handOffQueuedRow(box)
      expect(started.stdout).toContain(`${ROW} working in ${box.repo} on codex`)

      await box.positronic('handoff', 'abandon', ROW)
      const restarted = await box.positronic('handoff', box.repo, '--ask', 'Resume the queued work', '--harness', 'codex', '--row', ROW)
      expect(restarted.stdout).toContain(`${ROW} working in ${box.repo} on codex`)

      // The real daemon claims the night lane and meets the row while the handoff has it.
      daemon = box.daemon(run)
      await until(runLog, daemon, (event) => event['kind'] === 'task.held' && event['task'] === ROW)

      const finished = await box.positronic('handoff', 'finish', ROW, '--outcome', 'Finished by the handoff', '--spent', '2.5')
      expect(finished.stdout).toContain(`${ROW} done`)
      await until(runLog, daemon, (event) => event['kind'] === 'sentinel.seen' && event['task'] === ROW)

      await writeFile(join(box.control, '001-stop.json'), JSON.stringify({
        kind: 'control', verb: 'stop', runId: run, origin: { kind: 'human', via: 'cli' },
      }))
      const after = await until(runLog, daemon, (event) => event['kind'] === 'run.stopped')

      expect(after.filter((event) => event['kind'] === 'task.started' && event['task'] === ROW)).toEqual([])
      const herdrCalls = (await readFile(box.herdrLog, 'utf8')).split('\n').filter(Boolean)
      expect(herdrCalls.filter((call) => call.includes(`agent start ${ROW} `))).toHaveLength(2)
      expect(herdrCalls.filter((call) => call.includes('workspace create') && call.includes(`--label ${ROW}`))).toHaveLength(2)
      expect(herdrCalls.filter((call) => call.includes('workspace close'))).toEqual([])

      const budgets = await box.positronic('budgets')
      expect(budgets.stdout).toContain('recorded by nova: 2.5 USD in 1 record')
    } finally { await tidy(box, daemon) }
  }, 180_000)

  it('gives an abandoned row back to the lane only once its agent is gone from Herdr', async () => {
    const box = await scratchInstance()
    const log = (run: string) => join(box.instanceState, 'runs', run, 'log.jsonl')
    let daemon: ChildProcess | undefined
    try {
      await handOffQueuedRow(box)
      await writeFile(box.agentFile, '')
      await box.positronic('handoff', 'abandon', ROW)

      // The agent still has the row's name: the lane holds the row.
      daemon = box.daemon('b-agent-there')
      const held = await until(log('b-agent-there'), daemon, (event) => event['kind'] === 'task.held' && event['task'] === ROW)
      expect(held.filter((event) => event['kind'] === 'task.started')).toEqual([])
      await stopDaemon(daemon)

      await rm(box.agentFile)
      daemon = box.daemon('b-agent-gone')
      await until(log('b-agent-gone'), daemon, (event) => event['kind'] === 'task.started' && event['task'] === ROW)
    } finally { await tidy(box, daemon) }
  }, 180_000)
})
