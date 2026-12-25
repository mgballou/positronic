/**
 * The merge policy through the shipped daemon entry point.
 *
 * Real: the daemon process (`apps/daemon/src/bin.ts`), its one-second polls and
 * merge-cycle timer, control files, run log, the local bare Git remote, and every
 * branch commit the fake harness pushes.
 *
 * Stubbed, and labeled as such: Herdr (so no paid harness runs) and GitHub. The
 * `gh` executable on PATH is a stand-in that answers `gh repo view`, `gh pr view`,
 * `gh api .../compare` and `gh pr merge` from a fixture file of hosted pull request
 * states. It takes each branch's head and its distance behind main from the real bare
 * repository, and a merge writes a real merge commit onto the bare repository's main,
 * so every other branch falls behind. No hosted service is contacted.
 */
import { execFileSync, spawn } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { expect, it } from 'vitest'

import { CLAUDE_CODE_FIXTURES } from '../../../packages/deciding/src/adapter-kit/fixtures/claude-code.js'
import { questions, writeConfig } from '../../cli/src/install-config.js'
import { repairFor } from '../src/repair-row.js'
import { fakeHerdrSource } from './support/fake-herdr.js'
import { countProgress } from './support/progress-wait.js'

const REPO = 'owner/target'

/** GitHub's side, from a fixture file plus the bare repository. Plain JavaScript: it runs under any Node. */
const fakeGhSource = String.raw`import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'

const args = process.argv.slice(2)
const root = process.env.POSITRONIC_FAKE_GH_ROOT
const bare = process.env.POSITRONIC_FAKE_GH_BARE
const prsPath = join(root, 'prs.json')
const record = (value) => appendFileSync(join(root, 'calls.jsonl'), JSON.stringify({ ...value, at: Date.now() }) + '\n')
const identity = { GIT_AUTHOR_NAME: 'gh', GIT_AUTHOR_EMAIL: 'gh@example.invalid', GIT_COMMITTER_NAME: 'gh', GIT_COMMITTER_EMAIL: 'gh@example.invalid' }
const git = (...rest) => execFileSync('git', ['-C', bare, ...rest], { encoding: 'utf8', env: { ...process.env, ...identity } }).trim()
const out = (value) => process.stdout.write(JSON.stringify(value))
const fail = (message) => { process.stderr.write(message + '\n'); process.exit(1) }
const after = (flag) => args[args.indexOf(flag) + 1]

record({ args })
if (args[0] === 'repo' && args[1] === 'view') {
  out({ nameWithOwner: process.env.POSITRONIC_FAKE_GH_REPO, defaultBranchRef: { name: 'main' } })
} else if (args[0] === 'pr' && args[1] === 'list') {
  out([])
} else if (args[0] === 'pr' && args[1] === 'view') {
  const branch = args[2]
  const pr = JSON.parse(readFileSync(prsPath, 'utf8'))[branch]
  if (pr?.delay) await new Promise(resolve => setTimeout(resolve, pr.delay))
  if (pr === undefined) fail('no pull requests found for branch "' + branch + '"')
  const tip = git('rev-parse', 'refs/heads/' + branch)
  const rollup = {
    passed: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }],
    failed: [{ status: 'COMPLETED', conclusion: 'FAILURE' }],
    pending: [{ status: 'IN_PROGRESS' }],
  }[pr.check]
  const owner = { author: { login: 'owner' }, authorAssociation: 'OWNER', state: 'APPROVED' }
  const reviews = {
    // A review binds to the head it was given on: the fixture's reviewedSha when it pins one, else the current head.
    fresh: [{ ...owner, commit: { oid: pr.reviewedSha ?? tip } }],
    stale: [{ ...owner, commit: { oid: git('rev-parse', tip + '~1') } }],
    absent: [],
  }[pr.review]
  const comments = []
  if (pr.reviewComment === 'fresh') {
    comments.push({ authorAssociation: 'OWNER', body: 'Positronic review: clean ' + (pr.reviewedSha ?? tip) })
  } else if (pr.reviewComment === 'stale') {
    comments.push({ authorAssociation: 'OWNER', body: 'Positronic review: clean ' + git('rev-parse', tip + '~1') })
  } else if (pr.reviewComment === 'non-owner') {
    comments.push({ authorAssociation: 'COLLABORATOR', body: 'Positronic review: clean ' + (pr.reviewedSha ?? tip) })
  }
  out({ number: pr.number, state: pr.state, headRefOid: tip, baseRefName: pr.base ?? 'main', statusCheckRollup: rollup, reviews, comments })
} else if (args[0] === 'api' && args[1].startsWith('repos/' + process.env.POSITRONIC_FAKE_GH_REPO + '/compare/')) {
  const [base, head] = args[1].slice(args[1].lastIndexOf('/') + 1).split('...')
  out({ behind_by: Number(git('rev-list', '--count', head + '..refs/heads/' + base)) })
} else if (args[0] === 'api' && args[1].endsWith('/check-runs')) {
  const baseline = JSON.parse(readFileSync(join(root, 'baseline.json'), 'utf8'))
  const check_runs = {
    passed: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }],
    failed: [{ status: 'COMPLETED', conclusion: 'FAILURE' }],
    pending: [{ status: 'IN_PROGRESS' }],
  }[baseline.result]
  out({ check_runs })
} else if (args[0] === 'pr' && args[1] === 'edit') {
  const prs = JSON.parse(readFileSync(prsPath, 'utf8'))
  prs[args[2]].base = after('--base')
  writeFileSync(prsPath, JSON.stringify(prs))
} else if (args[0] === 'pr' && args[1] === 'merge') {
  const branch = args[2]
  const guard = after('--match-head-commit')
  const tip = git('rev-parse', 'refs/heads/' + branch)
  if (guard !== undefined && guard !== tip) fail('Head branch was modified. Review and try the merge again.')
  const prs = JSON.parse(readFileSync(prsPath, 'utf8'))
  prs[branch].state = 'MERGED'
  writeFileSync(prsPath, JSON.stringify(prs))
  // A real merge commit lands on main, so every other branch is now behind it.
  git('update-ref', 'refs/heads/main', git('commit-tree', 'refs/heads/main^{tree}', '-p', 'refs/heads/main', '-p', tip, '-m', 'merge ' + branch))
  appendFileSync(join(root, 'merges.jsonl'), JSON.stringify({ branch, args, tip }) + '\n')
} else {
  fail('unsupported fake gh command: ' + args.join(' '))
}
`

type Check = 'passed' | 'failed' | 'pending'
type Review = 'fresh' | 'stale' | 'absent'
type RowPlan = {
  readonly id: string
  readonly check: Check
  readonly review: Review
  readonly reviewComment?: 'fresh' | 'stale' | 'non-owner'
  /** Cut this row's branch from the older main commit, so main has a commit the branch lacks. */
  readonly staleBase?: true
  readonly after?: readonly string[]
}

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: 30_000 }).trim()
const commit = (cwd: string, message: string): void =>
  void git(cwd, '-c', 'user.name=Acceptance', '-c', 'user.email=acceptance@example.invalid', 'commit', '--no-gpg-sign', '-m', message)

const claudeScreen = (CLAUDE_CODE_FIXTURES.find((fixture) =>
  fixture.expected !== null && 'kind' in fixture.expected && fixture.expected.kind === 'ready') ?? CLAUDE_CODE_FIXTURES[0])?.input.text ?? ''

type Scenario = {
  readonly scratch: string
  readonly home: string
  readonly bin: string
  readonly state: string
  readonly herdr: string
  readonly gh: string
  readonly bare: string
  readonly folder: string
  readonly configRoot: string
  readonly run: string
  readonly baselinePath: string
  readonly sentinels: string
  readonly log: string
  readonly brokenSentinel?: string
  readonly manualRepair?: string
}

async function createScenario(rows: readonly RowPlan[], merge: Record<string, string> | undefined, label: string, baseline: Check = 'passed', brokenSentinel?: string): Promise<Scenario> {
  const scratch = await mkdtemp(join(tmpdir(), `positronic-production-merge-${label}-`))
  const [home, bin, state, herdr, gh, folder, seeding] = ['home', 'bin', 'state', 'herdr', 'gh', 'instance', 'seed']
    .map((name) => join(scratch, name)) as [string, string, string, string, string, string, string]
  await Promise.all([home, bin, state, herdr, gh, folder].map((path) => mkdir(path)))
  await writeFile(join(scratch, 'fake-herdr.ts'), fakeHerdrSource)
  await writeFile(join(scratch, 'fake-gh.mjs'), fakeGhSource)
  await writeFile(join(bin, 'herdr'), `#!/bin/sh\nexec node --experimental-strip-types "${join(scratch, 'fake-herdr.ts')}" "$@"\n`)
  await writeFile(join(bin, 'gh'), `#!/bin/sh\nexec node "${join(scratch, 'fake-gh.mjs')}" "$@"\n`)
  await Promise.all([chmod(join(bin, 'herdr'), 0o755), chmod(join(bin, 'gh'), 0o755)])

  // main has two commits; a row cut from the first is behind it.
  const bare = join(scratch, 'target.git')
  git(scratch, 'init', '--bare', '--initial-branch=main', bare)
  git(scratch, 'clone', bare, seeding)
  await writeFile(join(seeding, 'README.md'), 'one\n')
  git(seeding, 'add', 'README.md')
  commit(seeding, 'first main commit')
  const first = git(seeding, 'rev-parse', 'HEAD')
  await writeFile(join(seeding, 'README.md'), 'two\n')
  git(seeding, 'add', 'README.md')
  commit(seeding, 'second main commit')
  git(seeding, 'push', 'origin', 'HEAD:main')

  const answers = ['nova', folder, 'claude', '', '']
  const config = await questions(async () => answers.shift()!, home)
  if (label === 'baseline-failed') {
    const hour = (offset: number) => String((new Date().getHours() + offset) % 24).padStart(2, '0') + ':00'
    config.lanes.push({ name: 'night', at: hour(23), until: hour(4), on: true, refill: true })
  } else config.lanes.push({ name: 'night', at: '23:00', on: true })
  if (merge !== undefined) config.merge = merge as NonNullable<typeof config.merge>
  await writeConfig(config)
  const configRoot = join(state, 'positronic', config.name)
  const control = join(configRoot, 'control')
  await mkdir(control, { recursive: true })
  const run = `merge-${label}`

  const prs: Record<string, unknown> = {}
  for (const [index, row] of rows.entries()) {
    const cwd = join(scratch, `work-${row.id}`)
    git(scratch, 'clone', bare, cwd)
    git(cwd, 'checkout', '-b', `row/${row.id}`, row.staleBase === true ? first : 'origin/main')
    prs[`row/${row.id}`] = {
      number: index + 1,
      state: 'OPEN',
      check: row.check,
      review: row.review,
      ...(row.reviewComment === undefined ? {} : { reviewComment: row.reviewComment }),
    }
    await writeFile(join(control, `${String(index + 1).padStart(3, '0')}-add.json`), JSON.stringify({
      kind: 'add',
      runId: run,
      task: {
        id: row.id, budget: 1, minutes: 5, lock: null, cwd,
        brief: `Write a valid state sentinel for ${row.id}, commit your change, and push the current branch to origin.\nFull flow: write sentinel and push branch`,
        agent: { kind: 'claude' },
        ...(row.after === undefined ? {} : { preconditions: [{ kind: 'after', tasks: row.after }] }),
      },
      origin: { kind: 'human', via: 'cli' },
    }))
  }
  await writeFile(join(gh, 'prs.json'), JSON.stringify(prs))
  const baselinePath = join(configRoot, 'merge-cycle', `${run}.baselines.json`)
  await mkdir(join(configRoot, 'merge-cycle'), { recursive: true })
  await writeFile(join(gh, 'baseline.json'), JSON.stringify({ result: baseline }))
  return {
    scratch, home, bin, state, herdr, gh, bare, folder, configRoot, run,
    sentinels: join(configRoot, 'sentinels'), baselinePath,
    ...(brokenSentinel === undefined ? {} : { brokenSentinel }),
    ...(label === 'baseline-failed' ? { manualRepair: repairFor(run, REPO, 'main').id } : {}),
    log: join(configRoot, 'runs', run, 'log.jsonl'),
  }
}

function startDaemon(scenario: Scenario): ReturnType<typeof spawn> {
  return spawn(process.execPath, [
    '--import', 'tsx',
    fileURLToPath(new URL('../src/bin.ts', import.meta.url)),
    '--config', scenario.folder, '--lane', 'night', '--run', scenario.run,
  ], {
    env: {
      ...process.env,
      HOME: scenario.home,
      GIT_AUTHOR_NAME: 'test', GIT_COMMITTER_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_EMAIL: 'test@example.invalid',
      PATH: `${scenario.bin}:${process.env['PATH'] ?? ''}`,
      XDG_CONFIG_HOME: join(scenario.scratch, 'xdg-config'),
      XDG_CACHE_HOME: join(scenario.scratch, 'xdg-cache'),
      XDG_STATE_HOME: scenario.state,
      POSITRONIC_FAKE_HERDR_ROOT: scenario.herdr,
      POSITRONIC_FAKE_SENTINELS: scenario.sentinels,
      ...(scenario.brokenSentinel === undefined ? {} : { POSITRONIC_FAKE_BROKEN_SENTINEL: scenario.brokenSentinel }),
      ...(scenario.manualRepair === undefined ? {} : { POSITRONIC_FAKE_MANUAL_SENTINEL: scenario.manualRepair }),
      POSITRONIC_FAKE_SCREENS: JSON.stringify({ claude: claudeScreen }),
      POSITRONIC_FAKE_GH_ROOT: scenario.gh,
      POSITRONIC_FAKE_GH_BARE: scenario.bare,
      POSITRONIC_FAKE_GH_REPO: REPO,
      POSITRONIC_MERGE_POLL_MS: '1000',
    },
    stdio: 'ignore',
  })
}

/** The daemon and the stand-ins append while the test reads, so the last line may be half written; it is read again on the next poll. */
const lines = async (path: string): Promise<Array<Record<string, unknown>>> =>
  (await readFile(path, 'utf8').catch(() => '')).split('\n').filter(Boolean).flatMap((line) => {
    try { return [JSON.parse(line) as Record<string, unknown>] } catch { return [] }
  })
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const journalPath = (scenario: Scenario) => join(scenario.configRoot, 'merge-cycle', `${scenario.run}.jsonl`)
/** Merge cycles that judged at least one row: the daemon writes one journal entry for each. */
const cycles = async (scenario: Scenario) => (await lines(journalPath(scenario))).filter((entry) => entry['rows'] !== undefined).length

/**
 * The daemon's progress: its event log's size, and how many different merge judgments its journal
 * holds. Once a row has finished, every merge cycle (each second here) writes a journal entry with
 * a fresh `at` even when nothing moved, so an entry that repeats an earlier one apart from `at` is
 * not progress, nor is stand-in polling.
 */
async function written(scenario: Scenario): Promise<string> {
  // Not the log's size: the daemon appends `went-working` signals while nothing else happens.
  const size = countProgress((await readFile(scenario.log, 'utf8').catch(() => '')).split('\n').slice(0, -1))
  const judgments = new Set((await lines(journalPath(scenario))).map((entry) => JSON.stringify({ ...entry, at: undefined })))
  return `${size}:${judgments.size}`
}

/** How long the daemon may write nothing at all before a wait calls it stuck. */
const STALL_MS = 90_000

/**
 * Waits on the daemon's own progress, not the wall clock. Ten rows run one at a time (an ad hoc run's
 * lane cap is 1); that took 108 s in a passing Check on a slow runner, and a fixed 60 s deadline failed
 * Check three times while a pre-push suite ran beside it. A loaded machine slows the daemon
 * but never stops it writing, so this fails only when nothing it writes has grown for `STALL_MS`, or,
 * with `withinCycles`, once that many more merge cycles have judged the rows without `condition` holding.
 */
async function until(scenario: Scenario, condition: () => Promise<boolean>, what: string, withinCycles?: number): Promise<void> {
  const lastCycle = withinCycles === undefined ? Number.POSITIVE_INFINITY : (await cycles(scenario)) + withinCycles
  let size = await written(scenario)
  let movedAt = Date.now()
  for (;;) {
    if (await condition()) return
    if ((await cycles(scenario)) >= lastCycle) {
      if (await condition()) return
      throw new Error(`${withinCycles} merge cycles passed without ${what}`)
    }
    const now = await written(scenario)
    if (now !== size) {
      size = now
      movedAt = Date.now()
    } else if (Date.now() - movedAt > STALL_MS) {
      throw new Error(`The daemon wrote nothing for ${STALL_MS}ms while waiting for ${what}`)
    }
    await sleep(250)
  }
}

/** Lets `count` more merge cycles judge the rows, so a check that nothing merged has seen the daemon decide. */
async function letCyclesPass(scenario: Scenario, count: number): Promise<void> {
  const target = (await cycles(scenario)) + count
  await until(scenario, async () => (await cycles(scenario)) >= target, `${count} more merge cycles`)
}

async function withDaemon<T>(scenario: Scenario, body: (child: ReturnType<typeof spawn>) => Promise<T>): Promise<T> {
  const child = startDaemon(scenario)
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
  try {
    await new Promise<void>((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject) })
    return await body(child)
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM')
      await Promise.race([exited, sleep(5_000)])
    }
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL')
      await exited
    }
  }
}

const seen = async (scenario: Scenario): Promise<string[]> =>
  (await lines(scenario.log)).filter((event) => event['kind'] === 'sentinel.seen').map((event) => String(event['task']))
const merges = async (scenario: Scenario) => lines(join(scenario.gh, 'merges.jsonl'))
const ghCalls = async (scenario: Scenario) => (await lines(join(scenario.gh, 'calls.jsonl'))).map((call) => call['args'] as string[])

it('merges only the fresh-reviewed, green, correctly based, unstopped row whose dependencies merged', async () => {
  const rows: RowPlan[] = [
    { id: 'ready', check: 'pending', review: 'fresh' },
    { id: 'readychild', check: 'passed', review: 'fresh', after: ['ready'] },
    { id: 'noreview', check: 'passed', review: 'absent' },
    { id: 'blockedchild', check: 'passed', review: 'fresh', after: ['noreview'] },
    { id: 'stalerev', check: 'passed', review: 'stale' },
    { id: 'failing', check: 'failed', review: 'fresh' },
    { id: 'failingchild', check: 'passed', review: 'fresh', after: ['failing'] },
    { id: 'pending', check: 'pending', review: 'fresh' },
    { id: 'stalebase', check: 'passed', review: 'fresh', staleBase: true },
    { id: 'stoppedrow', check: 'passed', review: 'fresh' },
  ]
  const scenario = await createScenario(rows, { [REPO]: 'after-review' }, 'gates')
  try {
    // An earlier cycle of this run recorded a stop for this row; it is otherwise green, reviewed and current.
    await mkdir(join(scenario.configRoot, 'merge-cycle'), { recursive: true })
    await writeFile(join(scenario.configRoot, 'merge-cycle', `${scenario.run}.stops.json`),
      JSON.stringify({ version: 1, stopped: ['stoppedrow'] }))

    await withDaemon(scenario, async () => {
      await until(scenario, async () => (await seen(scenario)).length === rows.length, 'every row to finish')
      const baselines = JSON.parse(await readFile(scenario.baselinePath, 'utf8')) as Record<string, { phase: string; result: string }>
      expect(baselines.ready).toEqual({ phase: 'baseline', result: 'passed' })
      // Every other row is judged against the current base first; only then does `ready`'s check go green.
      await letCyclesPass(scenario, 3)
      expect(await merges(scenario)).toEqual([])
      const fixture = join(scenario.gh, 'prs.json')
      const prs = JSON.parse(await readFile(fixture, 'utf8')) as Record<string, { check: Check }>
      prs['row/ready']!.check = 'passed'
      await writeFile(fixture, JSON.stringify(prs))
      await until(scenario, async () => (await merges(scenario)).length >= 1, 'the eligible merge', 10)
      // main moved, so readychild is now behind and must wait, along with everything else.
      await letCyclesPass(scenario, 3)
      expect((await merges(scenario)).map((merge) => merge['branch'])).toEqual(['row/ready'])
      // The reviewer approved the child's current head. Its agent then brings the branch up to date: the
      // new head is green and on the base, but the approval names the old head, so it still waits.
      const pin = async (sha: string) => {
        const current = JSON.parse(await readFile(fixture, 'utf8')) as Record<string, { reviewedSha?: string }>
        current['row/readychild']!.reviewedSha = sha
        await writeFile(fixture, JSON.stringify(current))
      }
      await pin(git(scenario.bare, 'rev-parse', 'refs/heads/row/readychild'))
      const child = join(scenario.scratch, 'work-readychild')
      git(child, 'fetch', 'origin')
      git(child, '-c', 'user.name=Acceptance', '-c', 'user.email=acceptance@example.invalid', 'merge', '--no-gpg-sign', '-m', 'update from main', 'origin/main')
      git(child, 'push', 'origin', 'HEAD')
      await letCyclesPass(scenario, 3)
      expect((await merges(scenario)).map((merge) => merge['branch'])).toEqual(['row/ready'])
      // A new review on the new head releases it.
      await pin(git(scenario.bare, 'rev-parse', 'refs/heads/row/readychild'))
      await until(scenario, async () => (await merges(scenario)).length >= 2, 'the dependent merge after its update', 10)
      await letCyclesPass(scenario, 3)
    })

    const made = await merges(scenario)
    expect(made.map((merge) => merge['branch'])).toEqual(['row/ready', 'row/readychild'])
    for (const merge of made) {
      expect(merge['args']).toEqual(['pr', 'merge', merge['branch'], '--repo', REPO, '--merge', '--match-head-commit', merge['tip']])
    }

    // The only GitHub writes are those two merges; every other call is a read.
    const calls = await ghCalls(scenario)
    expect(calls.filter((args) => args[0] === 'pr' && args[1] === 'merge')).toHaveLength(2)
    expect(calls.every((args) => ['repo', 'pr', 'api'].includes(args[0] ?? ''))).toBe(true)

    const stops = JSON.parse(await readFile(join(scenario.configRoot, 'merge-cycle', `${scenario.run}.stops.json`), 'utf8')) as { stopped: string[] }
    expect(stops.stopped).toEqual(['failing', 'failingchild', 'stoppedrow'])

    const journal = await lines(journalPath(scenario))
    const decided = new Map<string, string>()
    for (const entry of journal) {
      for (const row of (entry['rows'] ?? []) as Array<{ id: string; action: string }>) {
        if (row.action === 'merge') decided.set(row.id, 'merge')
        else if (!decided.has(row.id)) decided.set(row.id, row.action)
      }
    }
    expect(Object.fromEntries(decided)).toMatchObject({
      noreview: 'wait-for-review', stalerev: 'wait-for-review', blockedchild: 'none',
      failing: 'stop', failingchild: 'stop', pending: 'none', stalebase: 'none', stoppedrow: 'stop',
    })
    expect(decided.get('ready')).toBe('merge')
    expect(decided.get('readychild')).toBe('merge')
  } finally {
    await rm(scenario.scratch, { recursive: true, force: true })
  }
}, 600_000)

it('makes no GitHub call and merges nothing when the config has no merge block', async () => {
  const scenario = await createScenario([{ id: 'ready', check: 'passed', review: 'fresh' }], undefined, 'default')
  try {
    await withDaemon(scenario, async () => {
      await until(scenario, async () => (await seen(scenario)).includes('ready'), 'the row to finish')
      // No cycle judges a row here, so there is no daemon signal to wait on: nothing must happen.
      await sleep(4_000)
    })

    expect(await merges(scenario)).toEqual([])
    // No merge block: the daemon never asks GitHub anything for the cycle (path gating lists pull requests only for rows with paths).
    expect((await ghCalls(scenario)).filter((args) => args[0] !== 'pr' || args[1] !== 'list')).toEqual([])
  } finally {
    await rm(scenario.scratch, { recursive: true, force: true })
  }
}, 300_000)

it('fails a broken sentinel after the stall limit and reaps the daemon before scratch cleanup', async () => {
  const scenario = await createScenario([{ id: 'broken', check: 'passed', review: 'fresh' }], undefined, 'broken-sentinel', 'passed', 'broken')
  let daemon: ReturnType<typeof spawn> | undefined
  try {
    await expect(withDaemon(scenario, async (child) => {
      daemon = child
      const sentinel = join(scenario.sentinels, 'broken.json')
      await until(scenario, async () => (await stat(sentinel).catch(() => null)) !== null, 'the broken sentinel')
      expect(await readFile(sentinel, 'utf8')).toBe('{ broken sentinel\n')
      await until(scenario, async () => false, 'the broken row to finish')
    })).rejects.toThrow(`The daemon wrote nothing for ${STALL_MS}ms`)
    expect(daemon).toBeDefined()
    expect(daemon!.exitCode !== null || daemon!.signalCode !== null).toBe(true)
    await rm(scenario.scratch, { recursive: true, force: true })
    expect(await stat(scenario.scratch).catch(() => null)).toBeNull()
  } finally {
    await rm(scenario.scratch, { recursive: true, force: true })
  }
}, 240_000)

it('fails a broken sentinel after the stall limit while merge cycles keep judging a finished row', async () => {
  // A merge block and a finished row make the daemon journal a merge judgment every cycle (each
  // second here). Those repeats are not progress, so the stall limit must still fire.
  const scenario = await createScenario([
    { id: 'waiting', check: 'passed', review: 'stale' },
    { id: 'broken', check: 'passed', review: 'fresh' },
  ], { [REPO]: 'after-review' }, 'broken-merge', 'passed', 'broken')
  try {
    await expect(withDaemon(scenario, async () => {
      await until(scenario, async () => (await seen(scenario)).includes('waiting'), 'the first row to finish')
      await until(scenario, async () => (await stat(join(scenario.sentinels, 'broken.json')).catch(() => null)) !== null, 'the broken sentinel')
      await until(scenario, async () => (await cycles(scenario)) >= 3, 'merge cycles to judge the finished row')
      await until(scenario, async () => false, 'the broken row to finish')
    })).rejects.toThrow(`The daemon wrote nothing for ${STALL_MS}ms`)
    expect(await merges(scenario)).toEqual([])
  } finally {
    await rm(scenario.scratch, { recursive: true, force: true })
  }
}, 240_000)

it('merges nothing for a repository the merge block does not name', async () => {
  const scenario = await createScenario([{ id: 'ready', check: 'passed', review: 'fresh' }], { 'owner/elsewhere': 'on-green' }, 'unnamed')
  try {
    await withDaemon(scenario, async () => {
      await until(scenario, async () => (await seen(scenario)).includes('ready'), 'the row to finish')
      // No cycle judges a row here, so there is no daemon signal to wait on: nothing must happen.
      await sleep(4_000)
    })

    expect(await merges(scenario)).toEqual([])
    expect((await ghCalls(scenario)).filter((args) => args[0] === 'pr' && args[1] === 'view')).toEqual([])
  } finally {
    await rm(scenario.scratch, { recursive: true, force: true })
  }
}, 300_000)

it('records a pending base check before starting a configured row', async () => {
  const scenario = await createScenario([{ id: 'baseline', check: 'passed', review: 'fresh' }], { [REPO]: 'on-green' }, 'baseline-pending', 'pending')
  try {
    await withDaemon(scenario, async () => {
      await until(scenario, async () => (await seen(scenario)).includes('baseline'), 'the pending baseline row to finish')
      const records = JSON.parse(await readFile(scenario.baselinePath, 'utf8')) as Record<string, { phase: string; result: string }>
      expect(records.baseline).toEqual({ phase: 'baseline', result: 'pending' })
      await letCyclesPass(scenario, 2)
      expect(await merges(scenario)).toEqual([])
    })
  } finally {
    await rm(scenario.scratch, { recursive: true, force: true })
  }
}, 300_000)

it('records the configured base check before the first harness commit and signals a failed baseline', async () => {
  const scenario = await createScenario([{ id: 'baseline', check: 'passed', review: 'fresh' }], { [REPO]: 'on-green' }, 'baseline-failed', 'failed')
  try {
    await withDaemon(scenario, async () => {
      await until(scenario, async () => (await seen(scenario)).includes('baseline'), 'the baseline row to finish')
      const records = JSON.parse(await readFile(scenario.baselinePath, 'utf8')) as Record<string, { phase: string; result: string }>
      expect(records.baseline).toEqual({ phase: 'baseline', result: 'failed' })
      await until(scenario, async () => (await lines(journalPath(scenario)))
        .some((entry) => entry['repairSignal'] !== undefined), 'the baseline repair signal', 10)
      const repair = repairFor(scenario.run, REPO, 'main')
      await until(scenario, async () => (await lines(scenario.log)).some(event =>
        event['kind'] === 'queue.edited' && JSON.stringify(event).includes(repair.id)), 'repair admission', 10)
      await until(scenario, async () => (await lines(scenario.log)).some(event =>
        event['kind'] === 'task.started' && event['task'] === repair.id), 'the repair task start', 10)
      // Supply the repair PR and sentinel as the separate checkout would.
      const seed = join(scenario.scratch, 'seed')
      git(seed, 'checkout', '-b', repair.branch)
      await writeFile(join(seed, 'fix'), 'fix')
      git(seed, 'add', 'fix')
      commit(seed, 'repair')
      git(seed, 'push', 'origin', 'HEAD')
      const path = join(scenario.gh, 'prs.json')
      const prs = JSON.parse(await readFile(path, 'utf8'))
      prs[repair.branch] = { number: 2, state: 'OPEN', check: 'passed', review: 'absent' }
      await writeFile(path, JSON.stringify(prs))
      await writeFile(join(scenario.sentinels, repair.id + '.json'), JSON.stringify({
        task: repair.id, finished_at: new Date().toISOString(), elapsed_minutes: 0,
        status: 'done', outcome: 'Repaired the baseline check.', next: null, produced: [],
        checks: [{ kind: 'self-check', name: 'verify repair', result: 'passed', evidence: 'the fix is in the bare remote' }],
      }))
      await until(scenario, async () => (await ghCalls(scenario)).some(args =>
        args.join(' ') === 'pr edit row/baseline --repo ' + REPO + ' --base ' + repair.branch), 'stacked PR', 10)
      expect(git(scenario.bare, 'show', 'row/baseline:fix')).toBe('fix')
      expect(git(scenario.bare, 'show', 'row/baseline:unattended-start.txt')).toContain('claude')

      // Simulate GitHub merging the repair and retargeting the feature between polls.
      const head = git(scenario.bare, 'rev-parse', 'row/baseline')
      const repairHead = git(scenario.bare, 'rev-parse', repair.branch)
      const base = git(seed, '-c', 'user.name=Acceptance', '-c', 'user.email=acceptance@example.invalid', 'commit-tree', repairHead + '^{tree}', '-p', 'origin/main', '-p', repairHead, '-m', 'Merge repair')
      git(seed, 'push', 'origin', base + ':refs/heads/main')
      const retargeted = JSON.parse(await readFile(path, 'utf8'))
      retargeted[repair.branch].state = 'MERGED'
      Object.assign(retargeted['row/baseline'], { base: 'main', reviewedSha: head })
      await writeFile(path, JSON.stringify(retargeted))

      expect(git(scenario.bare, 'rev-list', '--count', head + '..' + base)).toBe('1')
      await until(scenario, async () => (await merges(scenario)).some(merge => merge['branch'] === 'row/baseline'),
        'the automatically retargeted feature to merge', 5)
      expect(git(scenario.bare, 'rev-list', '--count', 'row/baseline..' + base)).toBe('0')
      expect(git(scenario.bare, 'show', 'row/baseline:fix')).toBe('fix')
    })
    const gh = await ghCalls(scenario)
    expect(gh.some((args) => args[0] === 'api' && args[1]?.endsWith('/check-runs'))).toBe(true)
    const checkCall = (await lines(join(scenario.gh, 'calls.jsonl'))).find((entry) =>
      (entry['args'] as string[] | undefined)?.[1]?.endsWith('/check-runs'))
    const firstPrompt = (await lines(join(scenario.herdr, 'calls.jsonl'))).find((entry) => entry['kind'] === 'agent.prompt')
    expect(checkCall?.['at']).toBeLessThan(firstPrompt?.['at'] as number)
    expect(await merges(scenario)).toMatchObject([{ branch: 'row/baseline' }])
    const journal = await lines(journalPath(scenario))
    expect(journal.some((entry) => entry['repairQueued'] === true && entry['repairSignal'] !== undefined)).toBe(true)
  } finally {
    await rm(scenario.scratch, { recursive: true, force: true })
  }
}, 300_000)

it('merges a ready row reviewed by an owner comment and rejects non-owner or stale comment reviews', async () => {
  const rows: readonly RowPlan[] = [
    { id: 'commentfresh', check: 'passed', review: 'absent', reviewComment: 'fresh' },
    { id: 'commentnonowner', check: 'passed', review: 'absent', reviewComment: 'non-owner' },
    { id: 'commentstale', check: 'passed', review: 'absent', reviewComment: 'stale' },
  ]
  const scenario = await createScenario(rows, { [REPO]: 'after-review' }, 'owner-comment')
  try {
    await withDaemon(scenario, async () => {
      await until(scenario, async () => (await seen(scenario)).length === rows.length, 'every row to finish')
      await until(scenario, async () => (await merges(scenario)).length >= 1, 'the owner-comment merge', 10)
      await letCyclesPass(scenario, 3)
      expect((await merges(scenario)).map((merge) => merge['branch'])).toEqual(['row/commentfresh'])
    })
    const made = await merges(scenario)
    expect(made).toHaveLength(1)
    expect(made[0]!['branch']).toBe('row/commentfresh')
    expect(made[0]!['args']).toEqual(['pr', 'merge', 'row/commentfresh', '--repo', REPO, '--merge', '--match-head-commit', made[0]!['tip']])
  } finally {
    await rm(scenario.scratch, { recursive: true, force: true })
  }
}, 300_000)

it.each(['waiting PR', 'repair PR'])('publishes the failed repair after a delayed %s read', async (delayed) => {
  const scenario = await createScenario([{ id: 'waiting', check: 'passed', review: 'fresh' }],
    { [REPO]: 'on-green' }, 'repair-failure', 'failed')
  try {
    const repair = repairFor(scenario.run, REPO, 'main')
    git(scenario.bare, 'branch', repair.branch, 'main')
    const path = join(scenario.gh, 'prs.json')
    const prs = JSON.parse(await readFile(path, 'utf8'))
    prs[repair.branch] = { number: 2, state: 'OPEN', check: 'failed', review: 'absent' }
    const branch = delayed === 'waiting PR' ? 'row/waiting' : repair.branch
    prs[branch].delay = 3500
    await writeFile(path, JSON.stringify(prs))
    await withDaemon(scenario, async () => {
      await until(scenario, async () => (await ghCalls(scenario))
        .some(args => args[0] === 'pr' && args[1] === 'view' && args[2] === branch), 'the outstanding PR read', 10)
      await writeFile(join(scenario.configRoot, 'control', 'stop.json'), JSON.stringify({
        kind: 'control', verb: 'stop', runId: scenario.run, origin: { kind: 'human', via: 'cli' },
      }))
      await until(scenario, async () => (await lines(scenario.log)).some(event =>
        event['kind'] === 'recap.published'), 'recap publication')
      const recap = JSON.parse(await readFile(join(scenario.configRoot, 'recaps', scenario.run + '.json'), 'utf8'))
      expect(recap.repairs).toMatchObject([{
        id: repair.id, reason: 'Repair checks failed', rechain: [{ id: 'waiting' }], completed: [],
      }])
      expect(await merges(scenario)).toEqual([])
    })
  } finally {
    await rm(scenario.scratch, { recursive: true, force: true })
  }
}, 300_000)
