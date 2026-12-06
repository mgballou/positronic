/**
 * Conflict row B: lane against handoff (proposal 007, row B).
 * Real entry points only: the daemon (`apps/daemon/src/bin.ts`) holds a run on
 * a scratch instance, and the `positronic` CLI (`apps/cli/src/bin.ts`) starts
 * and finishes a handoff against the same instance state.
 *
 * FIXTURE EVIDENCE: Herdr and `gh` are shell stand-ins first on PATH. They
 * record their calls and answer with canned JSON and a canned ready screen, so
 * no harness, session or provider is reached and nothing here says how a paid
 * harness behaves. The clock and the daemon's one-second polling are real.
 *
 * What this proves: a handoff finished through the CLI writes its sentinel into
 * the directory the daemon is configured to read for that instance (the path is
 * written out here, so a change to the daemon's reader would not turn this
 * test red), and the handoff's pane is the only harness start for its id.
 *
 * What it does not prove: that the run then stops owing the row. Today it does
 * not. The daemon reads a sentinel only for a row it started
 * (`apps/daemon/src/inputs.ts`, `readSentinels`), so the row stays pending; and
 * the CLI picks a fresh `h-` id, so no command names a queue row. The clause
 * stays `todo` in `packages/runtime/test/conflicts/b-lane-against-handoff.test.ts`.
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
  await Promise.all([home, folder, repo, bin, join(instanceState, 'control')].map((path) => mkdir(path, { recursive: true })))
  const answers = ['nova', folder, 'codex', '', '']
  const config = await questions(async () => answers.shift() ?? '', home)
  config.lanes.push({ name: 'night', at: '23:00', until: '08:00', on: true })
  await writeConfig(config)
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
    PATH: `${bin}:${process.env['PATH'] ?? ''}`,
  }
  const positronic = (...args: string[]) =>
    exec(process.execPath, [tsx, cliBin, ...args, '--folder', folder], { env, timeout: 60_000 })
  const daemon = (run: string): ChildProcess =>
    spawn(process.execPath, [tsx, daemonBin, '--config', folder, '--lane', 'night', '--run', run], {
      cwd: repoRoot, env, stdio: 'ignore',
    })
  return { scratch, repo, herdrLog, instanceState, control: join(instanceState, 'control'), positronic, daemon }
}

const addRow = (control: string, runId: string, row: Record<string, unknown>): Promise<void> =>
  writeFile(join(control, '001-add.json'), JSON.stringify({ kind: 'add', task: row, runId, origin: { kind: 'human', via: 'cli' } }))

describe('B: a row a handoff finishes, against the run that holds it', () => {
  it('lands the handoff sentinel where the daemon reads, and the daemon never starts the held row', async () => {
    const box = await scratchInstance()
    const run = 'b-handoff-run'
    const runLog = join(box.instanceState, 'runs', run, 'log.jsonl')
    let daemon: ChildProcess | undefined
    try {
      // The real daemon claims the night lane and opens the run.
      daemon = box.daemon(run)
      await until(runLog, daemon, (event) => event['kind'] === 'run.started')

      // The real CLI starts a handoff on the instance's integration lane.
      const started = await box.positronic('handoff', box.repo, '--ask', 'Finish the held row', '--harness', 'codex')
      const id = started.stdout.split(/\s/)[0] ?? ''
      expect(id).toMatch(/^h-[a-f0-9]{12}$/)
      expect(started.stdout).toContain(`${id} working in ${box.repo} on codex`)
      const record = JSON.parse(await readFile(join(box.instanceState, 'work', 'handoffs', `${id}.json`), 'utf8')) as Event
      expect(record).toMatchObject({ id, origin: 'handoff', integrationLane: 'nova-codex', state: 'working' })

      // The run holds a row with the handoff's id; its precondition keeps it unstarted.
      await addRow(box.control, run, {
        id, budget: 1, minutes: 5, lock: null, cwd: box.repo, brief: 'The row the handoff finishes.',
        preconditions: [{ kind: 'file-exists', glob: 'var/held/never-written.json' }],
      })
      await until(runLog, daemon, (event) => event['kind'] === 'queue.edited' &&
        JSON.stringify(event['edit']).includes(`"id":"${id}"`))

      // The real CLI finishes the handoff for the same id.
      const finished = await box.positronic('handoff', 'finish', id, '--outcome', 'Finished by the handoff')
      expect(finished.stdout).toContain(`${id} done`)
      expect(JSON.parse(await readFile(join(box.instanceState, 'sentinels', `${id}.json`), 'utf8'))).toMatchObject({
        task: id, status: 'done', outcome: 'Finished by the handoff',
      })

      // Barrier: one input pass reads the control files, then the sentinels
      // directory. A stop written after the sentinel landed is received in a
      // pass that also listed that sentinel.
      await writeFile(join(box.control, '002-stop.json'), JSON.stringify({
        kind: 'control', verb: 'stop', runId: run, origin: { kind: 'human', via: 'cli' },
      }))
      const after = await until(runLog, daemon, (event) => event['kind'] === 'run.stopped')

      // The held row's precondition never holds, so the daemon would not start it with or without a
      // handoff. These lines only show that the handoff's pane is the one harness start for the id.
      expect(after.filter((event) => event['kind'] === 'task.started' && event['task'] === id)).toEqual([])
      const herdrCalls = (await readFile(box.herdrLog, 'utf8')).split('\n').filter(Boolean)
      expect(herdrCalls.filter((call) => call.includes(`agent start ${id} `))).toHaveLength(1)
      expect(herdrCalls.filter((call) => call.includes('workspace create') && call.includes(`--label ${id}`))).toHaveLength(1)
    } finally {
      if (daemon !== undefined && daemon.exitCode === null) {
        const exited = new Promise((resolve) => daemon?.once('exit', resolve))
        // SIGTERM first: the tsx wrapper cannot relay SIGKILL, so it would leave the daemon running.
        daemon.kill('SIGTERM')
        await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 10_000))])
        if (daemon.exitCode === null && daemon.signalCode === null) daemon.kill('SIGKILL')
      }
      await rm(box.scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    }
  }, 180_000)
})
