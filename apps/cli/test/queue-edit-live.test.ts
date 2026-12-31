import { spawn, spawnSync } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, expect, it, vi } from 'vitest'

import { retryNameFor } from '../../daemon/src/proposals.js'
import { waitForProgress } from '../../daemon/test/support/progress-wait.js'
import { questions, writeConfig } from '../src/install-config.js'

/**
 * A real daemon and the real `positronic` command, each its own process, over a scratch HOME
 * with a stub `herdr`. A person at a shell reorders the night and ends it early.
 */
type Call = { readonly command: string; readonly args: readonly string[] }
type LogEvent = { readonly kind: string; readonly prompt?: string; readonly task?: string; readonly edit?: { readonly kind: string; readonly task?: unknown }; readonly outcome?: { readonly kind: string } }
type Night = { readonly root: string; readonly folder: string; readonly env: NodeJS.ProcessEnv; readonly log: string; readonly calls: string; readonly done: string }

const roots: string[] = []
const children: ChildProcess[] = []
afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode !== null || child.signalCode !== null) continue
    const gone = new Promise((resolve) => child.once('exit', resolve))
    child.kill('SIGKILL')
    await gone
  }
  // A terminal stub launched just before SIGKILL can still be finishing a write.
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true, maxRetries: 5 })
})

const STUB = `
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const root = process.env.STUB_ROOT
const argv = process.argv.slice(2), args = argv[0] === '--session' ? argv.slice(2) : argv
const [area, action, ...rest] = args, panesPath = join(root, 'panes.json')
appendFileSync(join(root, 'calls.jsonl'), JSON.stringify({ command: area + ' ' + action, args }) + '\\n')
const panes = JSON.parse(readFileSync(panesPath, 'utf8')), say = (result) => process.stdout.write(JSON.stringify({ result }))
if (area === 'workspace' && action === 'create') {
  const label = rest[rest.indexOf('--label') + 1]
  writeFileSync(panesPath, JSON.stringify([...panes, label]))
  say({ root_pane: { pane_id: 'task-' + label }, workspace: { workspace_id: 'workspace-' + label } })
} else if (action === 'list' && area === 'pane') say({ panes: panes.map((name) => ({ pane_id: 'task-' + name, workspace_id: 'workspace-' + name })) })
else if (action === 'list' && area === 'agent') say({ agents: panes.map((name) => ({ name, pane_id: 'task-' + name, workspace_id: 'workspace-' + name })) })
else if (action === 'list' && area === 'workspace') say({ workspaces: panes.map((name) => ({ label: name, workspace_id: 'workspace-' + name })) })
else if (area === 'pane' && action === 'read') say({ text: 'ready' })
else if (area === 'agent' && action === 'get') say({ agent: { agent_status: 'working' } })
else process.stdout.write('{}')
`

const two = (value: number) => String(value).padStart(2, '0')
const clock = (minutes: number) => { const at = new Date(Date.now() + minutes * 60_000); return `${two(at.getHours())}:${two(at.getMinutes())}` }

async function night(rows: readonly (readonly [string, Record<string, unknown>?])[], otherLane = ''): Promise<Night> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'positronic-queue-live-')))
  roots.push(root)
  const folder = join(root, 'instance'), home = join(root, 'home'), bin = join(root, 'bin')
  await Promise.all([home, bin, join(folder, 'queue', 'night'), join(folder, 'var', 'dispatch', 'done'), ...rows.map(([name]) => join(root, 'work', name))]
    .map((path) => mkdir(path, { recursive: true })))
  // The window is set around now, so the test reads the same at any hour.
  const answers = ['nova', folder, 'claude', 'claude', `night@${clock(-60)}-${clock(12 * 60)}${otherLane}`]
  await writeConfig(await questions(async () => answers.shift()!, home))
  await writeFile(join(folder, 'queue', 'night', 'tasks.json'), JSON.stringify({ tasks: rows.map(([name, extra]) => ({
    name, brief: `Do ${name}.`, cwd: join(root, 'work', name), lock: null, plan_minutes: 30, budget_minutes: 60, cost_budget: 1,
    agent: { kind: 'claude', model: 'claude-sonnet-5-5', effort: 'high' }, ...extra,
  })) }))
  await Promise.all([writeFile(join(root, 'panes.json'), '[]'), writeFile(join(root, 'stub.mjs'), STUB),
    writeFile(join(bin, 'herdr'), `#!/bin/sh\nexec "${process.execPath}" "${join(root, 'stub.mjs')}" "$@"\n`)])
  await chmod(join(bin, 'herdr'), 0o755)
  return {
    root, folder, calls: join(root, 'calls.jsonl'), done: join(folder, 'var', 'dispatch', 'done'),
    log: join(root, 'state', 'positronic', 'nova', 'runs', 'the-night', 'log.jsonl'),
    env: { ...process.env, HOME: home, XDG_STATE_HOME: join(root, 'state'), PATH: `${bin}:${process.env['PATH'] ?? ''}`, STUB_ROOT: root },
  }
}

function daemon(at: Night): ChildProcess {
  const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('../../daemon/src/bin.ts', import.meta.url)),
    '--config', at.folder, '--lane', 'night', '--run', 'the-night'], { env: at.env, stdio: 'ignore' })
  children.push(child)
  return child
}
/** The command a person types, from the instance folder. */
const positronic = (at: Night, ...args: string[]) => spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), fileURLToPath(new URL('../src/bin.ts', import.meta.url)), ...args],
  { cwd: at.folder, env: at.env, encoding: 'utf8', timeout: 60_000 })

async function scheduleRunWithLogSwap(at: Night, replacement: 'empty' | 'copy') {
  const bin = join(at.root, 'bin')
  await rename(join(bin, 'herdr'), join(bin, 'herdr-base'))
  // The pane read happens after observation has replayed the active row.
  await writeFile(join(bin, 'herdr'), `#!/bin/sh
set -e
case "$*" in
  *"pane read task-first "*)
    marker="$STUB_ROOT/swap-log"
    if [ -f "$marker" ]; then
      log=$(cat "$marker")
      mv "$marker" "$marker.used"
      if [ '${replacement}' = 'copy' ]; then
        cp "$log" "$log.replacement"
      else
        : > "$log.replacement"
      fi
      mv "$log" "$log.moved"
      mv "$log.replacement" "$log"
      echo 'stub pane read failed' >&2
      exit 1
    fi
    ;;
esac
exec "$STUB_ROOT/bin/herdr-base" "$@"
`, { mode: 0o755 })
  for (const tool of ['gh', 'systemctl']) {
    await writeFile(join(bin, tool), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  }
  const child = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), fileURLToPath(new URL('../src/bin.ts', import.meta.url)),
    'schedule', 'run', '--folder', at.folder, '--lane', 'night'], {
    env: {
      ...at.env, XDG_CONFIG_HOME: join(at.root, 'config'), XDG_DATA_HOME: join(at.root, 'data'),
      XDG_RUNTIME_DIR: join(at.root, 'runtime'), XDG_CACHE_HOME: join(at.root, 'cache'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  children.push(child)
  let output = ''
  const capture = (text: string) => { output += text }
  child.stderr.setEncoding('utf8').on('data', capture)
  child.stdout.setEncoding('utf8').on('data', capture)
  const exit = new Promise<void>(resolve => child.once('close', () => resolve()))
  return { child, exit, output: () => output }
}

const lines = async <T>(path: string): Promise<T[]> => (await readFile(path, 'utf8').catch(() => '')).split('\n').slice(0, -1).map((line) => JSON.parse(line) as T)
const started = async (at: Night) => (await lines<Call>(at.calls)).filter((call) => call.command === 'workspace create').map((call) => call.args[call.args.indexOf('--label') + 1])
const wait = <T>(at: Night, child: ChildProcess, read: () => Promise<T>, ready: (value: T) => boolean, what: string) => waitForProgress(child, read, ready, [at.log], what)
const starts = (at: Night, child: ChildProcess, ...names: string[]) => wait(at, child, () => started(at), (seen) => seen.length >= names.length, `${names.at(-1)} to start`)
  .then((seen) => expect(seen).toEqual(names))
const loaded = (at: Night, child: ChildProcess, count: number) => wait(at, child, () => lines<LogEvent>(at.log),
  (events) => events.filter((event) => event.kind === 'queue.edited' && event.edit?.kind === 'add').length >= count, `${count} rows to load`)
const finish = async (at: Night, task: string) => {
  const path = join(at.done, `${task}.json`)
  await writeFile(path, JSON.stringify({ task, finished_at: new Date().toISOString(), elapsed_minutes: 1, status: 'done', outcome: `Did ${task}.`, next: null, produced: [] }))
  // The record must be newer than the task's start.
  const fresh = new Date(Date.now() + 2_000)
  await utimes(path, fresh, fresh)
}
const order = (stdout: string) => [...stdout.matchAll(/^ {2}\d+\. (\S+) {2}(\w+)/gm)].map(([, id, status]) => `${id} ${status}`)

it.each(['empty', 'copy'] as const)('stops a scheduled run when task observation finds a %s replacement log', async (replacement) => {
  const at = await night([['first']])
  const fire = await scheduleRunWithLogSwap(at, replacement)
  const runDir = join(at.root, 'state', 'positronic', 'nova', 'runs')
  const [run] = await wait(at, fire.child, () => readdir(runDir).catch(() => []), names => names.length === 1, 'the scheduled run')
  const log = join(runDir, run!, 'log.jsonl')
  // Starting the task reads its pane twice. Arm the swap after a polling read as well.
  await wait(at, fire.child, () => lines<Call>(at.calls),
    calls => calls.filter(call => call.command === 'pane read' && call.args[2] === 'task-first').length >= 3,
    'the first task to finish its startup reads and reach observation')
  const marker = join(at.root, 'swap-log')
  await writeFile(`${marker}.next`, log)
  await rename(`${marker}.next`, marker)
  const movedLog = `${log}.moved`
  await vi.waitFor(async () => {
    expect((await lines<LogEvent>(movedLog)).at(-1)).toMatchObject({
      kind: 'daemon.fault_observed', operation: 'pane observation', task: 'first',
    })
  }, { timeout: 15_000 })
  await vi.waitFor(() => expect(fire.child.exitCode, fire.output()).toBe(6), { timeout: 15_000 })
  await fire.exit
  const moved = await readFile(movedLog, 'utf8')
  const beforeFault = moved.lastIndexOf('\n', moved.length - 2) + 1
  expect(fire.output()).toContain('another file has taken its place')
  expect(fire.output()).toContain('stopped on a daemon fault')
  expect(await readFile(log, 'utf8')).toBe(replacement === 'empty' ? '' : moved.slice(0, beforeFault))
}, 60_000)

it('puts a row at the top of a live night and ends the night early', async () => {
  // A row held before the run began stays out of it, though its file lists it first.
  const at = await night([['asleep', { hold: true }], ['first'], ['second'], ['third'], ['last']])
  const child = daemon(at)
  await loaded(at, child, 4)
  await starts(at, child, 'first')

  expect(positronic(at, 'queue', 'move', 'last', '--top')).toMatchObject({ status: 0, stderr: '', stdout: 'Moved last to the top of night.\nthe-night has the new order.\n' })
  expect(order(positronic(at, 'queue', 'list').stdout)).toEqual(['first running', 'last waiting', 'second waiting', 'third waiting', 'asleep held'])
  for (const args of [['move', 'first', '--bottom'], ['drop', 'first', '--force'], ['hold', 'first']]) {
    const refused = positronic(at, 'queue', ...args)
    expect(refused.status).toBe(1)
    expect(refused.stderr).toMatch(/first has started in the-night, so it cannot be moved, held or dropped\. To stop it, close its pane: herdr .*pane close task-first/)
  }
  await finish(at, 'first')
  await starts(at, child, 'first', 'last')

  // Each waiting row plans 30 minutes, so none fits before a cutoff five minutes out. `last` runs on past it.
  const until = positronic(at, 'run', 'until', clock(5))
  expect(until).toMatchObject({ status: 0, stderr: '' })
  expect(until.stdout).toMatch(/^the-night starts no row that would run past \d\d:\d\d on [\d-]{10}; what runs may finish\.\n$/)
  await finish(at, 'last')
  const events = await wait(at, child, () => lines<LogEvent>(at.log), (seen) => seen.some((event) => event.prompt === 'build-recap'), 'the run to close its night')
  expect(events.filter((event) => event.kind === 'sentinel.seen').map((event) => event.task)).toEqual(['first', 'last'])
  expect(await started(at)).toEqual(['first', 'last'])
}, 240_000)

it('holds, releases, adds and drops rows of a live night', async () => {
  const at = await night([['first'], ['second'], ['third', { preconditions: [{ kind: 'after', tasks: ['second'] }] }], ['last']])
  const child = daemon(at)
  await loaded(at, child, 4)
  await starts(at, child, 'first')

  const held = positronic(at, 'queue', 'hold', 'second')
  expect(held).toMatchObject({ status: 0, stderr: '' })
  expect(held.stdout).toContain('These wait for it: third\nthe-night has it.\n')
  await finish(at, 'first')
  // `second` is held and `third` waits for it, so the run goes on to `last`.
  await starts(at, child, 'first', 'last')
  expect(order(positronic(at, 'queue', 'list').stdout)).toContain('second held')

  const extra = join(at.root, 'extra.json')
  await writeFile(extra, JSON.stringify({ ...(JSON.parse(await readFile(join(at.folder, 'queue', 'night', 'tasks.json'), 'utf8')) as { tasks: object[] }).tasks[0], name: 'extra' }))
  expect(positronic(at, 'queue', 'add', extra, '--top')).toMatchObject({ status: 0, stderr: '', stdout: 'Added extra to night.\nthe-night has it.\nthe-night has the new order.\n' })
  expect(positronic(at, 'queue', 'release', 'second')).toMatchObject({ status: 0, stderr: '' })
  expect(order(positronic(at, 'queue', 'list').stdout).filter((line) => !line.includes('ended'))).toEqual(['extra waiting', 'second waiting', 'third waiting', 'last running'])

  const refused = positronic(at, 'queue', 'drop', 'second')
  expect(refused).toMatchObject({ status: 1 })
  expect(refused.stderr).toContain('these wait for second and could never start: third')
  expect(positronic(at, 'queue', 'drop', 'extra')).toMatchObject({ status: 0, stdout: 'Dropped extra. Its row is kept at var/queue-archive/extra.json.\nthe-night has it.\n' })
  await finish(at, 'last')
  await starts(at, child, 'first', 'last', 'second')
  await finish(at, 'second')
  await starts(at, child, 'first', 'last', 'second', 'third')
}, 240_000)

it('moves a retry the live run filed without sending it to that run', async () => {
  const retry = retryNameFor('the-night', 'first')
  const at = await night([['first'], ['second'], [retry, { brief: `queue/briefs/${retry}.md`, retry: { run: 'the-night', lane: 'night', task: 'first' } }]])
  await mkdir(join(at.folder, 'queue', 'briefs'))
  await writeFile(join(at.folder, 'queue', 'briefs', `${retry}.md`), 'Finish the first task.\n')
  const child = daemon(at)
  await loaded(at, child, 2)
  expect(positronic(at, 'queue', 'move', retry, '--top')).toMatchObject({ status: 0, stderr: '', stdout: `Moved ${retry} to the top of night.\n` })
  expect((await lines<LogEvent>(at.log)).filter((event) => event.kind === 'control.received')).toEqual([])
}, 60_000)

it('refuses started rows and applies queue edits when a named run restarts', async () => {
  const at = await night([['first'], ['second'], ['third'], ['fourth'], ['fifth']])
  const child = daemon(at)
  await loaded(at, child, 5)
  await starts(at, child, 'first')
  await wait(at, child, () => lines<LogEvent>(at.log), (events) => events.some((event) =>
    event.kind === 'task.started' && event.task === 'first'), 'the first start to be logged')
  const gone = new Promise((resolve) => child.once('exit', resolve))
  child.kill('SIGKILL')
  await gone
  for (const args of [['move', 'first', '--bottom'], ['hold', 'first'], ['drop', 'first']]) {
    expect.soft(positronic(at, 'queue', ...args)).toMatchObject({ status: 1, stderr: expect.stringContaining('has started') })
  }
  expect(positronic(at, 'queue', 'hold', 'second')).toMatchObject({ status: 0 })
  expect(positronic(at, 'queue', 'drop', 'third')).toMatchObject({ status: 0 })
  expect(positronic(at, 'queue', 'move', 'fifth', '--top')).toMatchObject({ status: 0 })
  const resumed = daemon(at)
  await wait(at, resumed, () => lines<LogEvent>(at.log), (events) => events.some((event) =>
    event.edit?.kind === 'reorder' && event.outcome?.kind === 'applied'), 'the stopped run to apply its moves')
  await finish(at, 'first')
  const afterFirst = () => started(at).then((seen) => seen.filter((name) => name !== 'first'))
  expect(await wait(at, resumed, afterFirst, (seen) => seen.length >= 1, 'fifth to start')).toEqual(['fifth'])
  await finish(at, 'fifth')
  expect(await wait(at, resumed, afterFirst, (seen) => seen.length >= 2, 'fourth to start')).toEqual(['fifth', 'fourth'])
}, 240_000)

it.each([
  { verb: 'hold', pending: false },
  { verb: 'drop', pending: false },
  { verb: 'hold', pending: true },
  { verb: 'drop', pending: true },
])('retries $verb after a failed control write (pending: $pending)', async ({ verb, pending }) => {
  const at = await night([['first'], ['second'], ['third']])
  if (pending) {
    const path = join(at.folder, 'queue', 'night', 'tasks.json')
    const { tasks } = JSON.parse(await readFile(path, 'utf8')) as { tasks: Record<string, unknown>[] }
    await writeFile(path, JSON.stringify([tasks[0], tasks[2]]))
    const dir = join(at.folder, 'queue', 'pending')
    await mkdir(dir)
    await writeFile(join(dir, 'second.json'), JSON.stringify({ ...tasks[1], lane: 'night' }))
  }
  const args = [verb, 'second', ...(pending ? ['--lane', 'pending'] : [])]
  const child = daemon(at)
  await loaded(at, child, 3)
  await starts(at, child, 'first')
  const control = join(at.log, '../../../control')
  await mkdir(control, { recursive: true })
  await chmod(control, 0o500)
  try {
    expect(positronic(at, 'queue', ...args)).toMatchObject({ status: 1, stderr: expect.stringContaining('not written') })
  } finally {
    await chmod(control, 0o700)
  }
  expect(positronic(at, 'queue', ...args)).toMatchObject({ status: 0, stdout: expect.stringContaining('the-night has it.') })
  if (verb === 'drop') expect(await readdir(join(at.folder, 'var', 'queue-archive'))).toEqual(['second.json'])
  await finish(at, 'first')
  await starts(at, child, 'first', 'third')
}, 240_000)

/** Give `at` a second daily lane and move the rows after the first into the shared folder, with no lane named. */
async function loosen(at: Night): Promise<void> {
  const path = join(at.folder, 'queue', 'night', 'tasks.json')
  const { tasks } = JSON.parse(await readFile(path, 'utf8')) as { tasks: Record<string, unknown>[] }
  await writeFile(path, JSON.stringify(tasks.slice(0, 1)))
  await mkdir(join(at.folder, 'queue', 'pending'))
  await writeFile(join(at.folder, 'queue', 'pending', 'loose.json'), JSON.stringify(tasks.slice(1)))
}
const DAY = `,day@${clock(13 * 60)}-${clock(14 * 60)}`
/** Run one command while no control record can be written. */
async function undelivered(at: Night, ...args: string[]): Promise<void> {
  const control = join(at.log, '../../../control')
  await mkdir(control, { recursive: true })
  await chmod(control, 0o500)
  try {
    expect(positronic(at, 'queue', ...args)).toMatchObject({ status: 1, stderr: expect.stringContaining('not written') })
  } finally {
    await chmod(control, 0o700)
  }
}
const kill = async (child: ChildProcess) => {
  const gone = new Promise((resolve) => child.once('exit', resolve))
  child.kill('SIGKILL')
  await gone
}

it('releases an unassigned pending row to its place in the live queue', async () => {
  const at = await night([['first'], ['second'], ['third']], DAY)
  await loosen(at)
  const child = daemon(at)
  await loaded(at, child, 3)
  await starts(at, child, 'first')
  expect(positronic(at, 'queue', 'hold', 'second')).toMatchObject({ status: 0, stderr: '' })
  expect(positronic(at, 'queue', 'release', 'second')).toMatchObject({ status: 0, stderr: '' })
  expect(order(positronic(at, 'queue', 'list', '--lane', 'night').stdout)).toEqual(['first running', 'second waiting', 'third waiting'])
  await finish(at, 'first')
  await starts(at, child, 'first', 'second')
}, 240_000)

// Each edit after a failed assignment must still take the row out of the lane it left.
it.each([
  { then: ['move', 'second', '--lane', 'day', '--top'] },
  { then: ['move', 'second', '--bottom'] },
  { then: ['hold', 'second'] },
  { then: ['release', 'second'] },
  { then: ['drop', 'second'] },
])('takes a row off its old lane when $then follows a failed assignment', async ({ then }) => {
  const at = await night([['first'], ['second'], ['third']], DAY)
  await loosen(at)
  const child = daemon(at)
  await loaded(at, child, 3)
  await starts(at, child, 'first')
  await undelivered(at, 'move', 'second', '--lane', 'day', '--top')
  expect(positronic(at, 'queue', ...then)).toMatchObject({ status: 0, stderr: '', stdout: expect.stringContaining('the-night has it.') })
  expect(positronic(at, 'queue', 'list', '--lane', 'night').stdout).not.toContain('second')
  await finish(at, 'first')
  await starts(at, child, 'first', 'third')
}, 240_000)

it('delivers a failed hold when the held row is moved', async () => {
  const at = await night([['first'], ['second'], ['third']])
  const child = daemon(at)
  await loaded(at, child, 3)
  await starts(at, child, 'first')
  await undelivered(at, 'hold', 'second')
  expect(positronic(at, 'queue', 'move', 'second', '--top')).toMatchObject({ status: 0, stderr: '' })
  await finish(at, 'first')
  await starts(at, child, 'first', 'third')
}, 240_000)

it('delivers a failed release when the row is moved', async () => {
  const at = await night([['first'], ['second'], ['third']])
  const child = daemon(at)
  await loaded(at, child, 3)
  await starts(at, child, 'first')
  expect(positronic(at, 'queue', 'hold', 'second')).toMatchObject({ status: 0 })
  await undelivered(at, 'release', 'second')
  expect(positronic(at, 'queue', 'move', 'second', '--top')).toMatchObject({ status: 0, stderr: '' })
  await finish(at, 'first')
  await starts(at, child, 'first', 'second')
}, 240_000)

it('delivers a failed add when the row is moved', async () => {
  const at = await night([['first'], ['second']])
  const child = daemon(at)
  await loaded(at, child, 2)
  await starts(at, child, 'first')
  const { tasks } = JSON.parse(await readFile(join(at.folder, 'queue', 'night', 'tasks.json'), 'utf8')) as { tasks: Record<string, unknown>[] }
  const urgent = join(at.root, 'urgent.json')
  await mkdir(join(at.root, 'work', 'urgent'))
  await writeFile(urgent, JSON.stringify({ ...tasks[1], name: 'urgent', cwd: join(at.root, 'work', 'urgent') }))
  await undelivered(at, 'add', urgent, '--lane', 'night', '--top')
  expect(positronic(at, 'queue', 'move', 'urgent', '--top')).toMatchObject({ status: 0, stderr: '' })
  await finish(at, 'first')
  await starts(at, child, 'first', 'urgent')
}, 240_000)

it('repeats a failed release to a stopped run that never read the row', async () => {
  const at = await night([['first'], ['second', { hold: true }], ['third']])
  const child = daemon(at)
  await loaded(at, child, 2)
  await starts(at, child, 'first')
  await wait(at, child, () => lines<LogEvent>(at.log), (events) => events.some((event) => event.kind === 'task.started'), 'the first start to be logged')
  await kill(child)
  await undelivered(at, 'release', 'second')
  expect(positronic(at, 'queue', 'release', 'second')).toMatchObject({ status: 0, stderr: '' })
  const resumed = daemon(at)
  await loaded(at, resumed, 3)
  await wait(at, resumed, () => lines<LogEvent>(at.log), (events) => events.some((event) => event.edit?.kind === 'reorder'), 'the order to be read')
  await finish(at, 'first')
  const next = () => started(at).then((seen) => seen.filter((name) => name !== 'first'))
  expect(await wait(at, resumed, next, (seen) => seen.length >= 1, 'the next row to start')).toEqual(['second'])
}, 240_000)

it('repeats a failed drop, and leaves alone a run whose own lane has a row of that name', async () => {
  const at = await night([['first'], ['second'], ['third']], DAY)
  const child = daemon(at)
  await loaded(at, child, 3)
  await starts(at, child, 'first')
  const [, second] = (JSON.parse(await readFile(join(at.folder, 'queue', 'night', 'tasks.json'), 'utf8')) as { tasks: object[] }).tasks
  await mkdir(join(at.folder, 'queue', 'day'))
  await writeFile(join(at.folder, 'queue', 'day', 'tasks.json'), JSON.stringify([second]))
  expect(positronic(at, 'queue', 'move', 'second', '--lane', 'day', '--top')).toMatchObject({ status: 0, stderr: '' })
  expect(order(positronic(at, 'queue', 'list', '--lane', 'night').stdout)).toContain('second waiting')
  await undelivered(at, 'drop', 'second', '--lane', 'night')
  expect(positronic(at, 'queue', 'drop', 'second', '--lane', 'night')).toMatchObject({ status: 0, stderr: '' })
  expect(positronic(at, 'queue', 'list', '--lane', 'day').stdout).toContain('second  waiting')
  await finish(at, 'first')
  await starts(at, child, 'first', 'third')
}, 240_000)
