import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { decide } from '../../../packages/deciding/src/decide.js'
import { EMPTY_RUN_STATE } from '../../../packages/deciding/src/event.js'
import type { RunSeed, RunState } from '../../../packages/deciding/src/event.js'
import { absPath, costPerPoint, dollars, instant, mins, percent, runId, taskId, zone } from '../../../packages/deciding/src/primitives.js'
import type { Task } from '../../../packages/deciding/src/queue.js'
import { FileEventLog } from '../../../packages/store/src/file-event-log.js'
import { gateCodexTrust, readCodexProjects, trustProbeFor } from '../src/codex-trust-reader.js'

const SEED: RunSeed = {
  zone: zone('America/New_York'),
  rate: costPerPoint(0.39),
  ceiling: percent(85),
  deadline: instant(1_787_486_400_000),
  concurrency: 1, // one seat: a held row that took it would starve the row behind
  idleSpan: mins(20),
  refill: false,
  recapWait: mins(10),
}
const NOW = instant(1_787_461_650_000)

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'protocol.file.allow=always', ...args], { encoding: 'utf8' })

let scratch: string
let repo: string
let worktree: string
let submodule: string
let parentRepo: string
let configFile: string
let folder: string

beforeAll(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), 'positronic-codex-trust-')))
  folder = join(scratch, 'instance')
  mkdirSync(folder, { recursive: true })
  configFile = join(scratch, 'codex', 'config.toml')
  mkdirSync(join(scratch, 'codex'), { recursive: true })

  repo = join(scratch, 'projects', 'repo')
  mkdirSync(join(repo, 'src', 'deep'), { recursive: true })
  git(repo, 'init', '-q', '-b', 'main')
  writeFileSync(join(repo, 'src', 'deep', 'a.txt'), 'a\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-q', '--no-gpg-sign', '-m', 'one')
  worktree = join(scratch, 'worktrees', 'repo-feature')
  git(repo, 'worktree', 'add', '-q', '-b', 'feature', worktree)

  const lib = join(scratch, 'lib')
  mkdirSync(lib, { recursive: true })
  git(lib, 'init', '-q', '-b', 'main')
  writeFileSync(join(lib, 'l.txt'), 'l\n')
  git(lib, 'add', '.')
  git(lib, 'commit', '-q', '--no-gpg-sign', '-m', 'lib')
  parentRepo = join(scratch, 'projects', 'super')
  mkdirSync(parentRepo, { recursive: true })
  git(parentRepo, 'init', '-q', '-b', 'main')
  git(parentRepo, 'submodule', 'add', '-q', lib, 'vendor/lib')
  git(parentRepo, 'commit', '-q', '--no-gpg-sign', '-m', 'add submodule')
  submodule = join(parentRepo, 'vendor', 'lib')
})

afterAll(() => rmSync(scratch, { recursive: true, force: true }))

const config = (...tables: readonly (readonly [string, string])[]): void =>
  writeFileSync(configFile, tables.map(([path, level]) => `[projects.${JSON.stringify(path)}]\ntrust_level = "${level}"\n`).join('\n'))

const codexRow = (id: string, cwd: string): Task => ({
  id: taskId(id), budget: dollars(5), minutes: mins(30), lock: null, cwd: absPath(cwd), brief: `queue/briefs/${id}.md`,
  agent: { kind: 'codex' },
})
const claudeRow = (id: string, cwd: string): Task => ({ ...codexRow(id, cwd), agent: { kind: 'claude' } })

const freshLog = async (name: string) => FileEventLog.open(absPath(scratch), runId(name))

/** One daemon tick: the gate reads trust and appends, then `decide` sees the replayed state. */
async function tick(log: FileEventLog, queue: readonly Task[], seeded: RunState) {
  const state = await log.replay({ ...seeded, queue, phase: 'dispatching' })
  const changed = await gateCodexTrust({ state, log, folder, configFile, now: NOW })
  const after = changed ? await log.replay({ ...seeded, queue, phase: 'dispatching' }) : state
  const starts = decide(after, NOW).commands.flatMap((command) => (command.kind === 'start-task' ? [String(command.task)] : []))
  return { changed, state: after, starts }
}

describe('the reader over a temp config.toml', () => {
  it('reads each entry and its level', async () => {
    config([repo, 'trusted'], [worktree, 'untrusted'])
    const projects = await readCodexProjects(configFile)
    expect(projects?.get(repo)).toBe('trusted')
    expect(projects?.get(worktree)).toBe('untrusted')
  })

  it('reads a missing file as null, not as an empty config', async () => {
    expect(await readCodexProjects(join(scratch, 'nowhere', 'config.toml'))).toBeNull()
  })

  it('resolves a linked worktree to its main checkout, and a subdirectory to its repo', async () => {
    expect((await trustProbeFor(worktree)).root).toBe(repo)
    expect((await trustProbeFor(join(repo, 'src', 'deep'))).root).toBe(repo)
  })

  it('gives a submodule, a plain folder and a missing directory no git root', async () => {
    expect((await trustProbeFor(submodule)).root).toBeNull()
    expect((await trustProbeFor(join(scratch, 'projects'))).root).toBeNull()
    expect((await trustProbeFor(join(scratch, 'does-not-exist'))).root).toBeNull()
  })

  it('reads a symlinked cwd as its real path too', async () => {
    const link = join(scratch, 'link-to-repo')
    symlinkSync(repo, link)
    const probe = await trustProbeFor(link)
    expect(probe.cwd).toBe(link)
    expect(probe.realCwd).toBe(repo)
  })

  it('gives a relative cwd no root', async () => {
    expect((await trustProbeFor('relative/dir')).root).toBeNull()
  })
})

describe('gateCodexTrust at claim', () => {
  it('holds an untrusted Codex row before it takes a lock or pane, and a Claude row behind it starts', async () => {
    config()
    const log = await freshLog('untrusted-then-claude')
    const { changed, state, starts } = await tick(log, [codexRow('codex-row', repo), claudeRow('claude-row', repo)], EMPTY_RUN_STATE(SEED))
    expect(changed).toBe(true)
    expect(state.heldRows).toHaveLength(1)
    expect(state.heldRows?.[0]).toMatchObject({ task: 'codex-row', cwd: repo, file: configFile })
    expect(state.heldRows?.[0]?.why).toContain(repo)
    expect(state.heldRows?.[0]?.why).toContain(configFile)
    expect(starts).toEqual(['claude-row']) // the one seat went to the row behind
    expect(state.running).toHaveLength(0)
    expect(state.started).not.toContain('codex-row')
    await log.close()
  })

  it('holds once, not once a tick, and lifts the hold when the cwd is trusted', async () => {
    config()
    const log = await freshLog('lift')
    const rows = [codexRow('codex-row', repo)]
    expect((await tick(log, rows, EMPTY_RUN_STATE(SEED))).starts).toEqual([])
    const second = await tick(log, rows, EMPTY_RUN_STATE(SEED))
    expect(second.changed).toBe(false)
    expect(second.state.heldRows).toHaveLength(1)

    config([repo, 'trusted'])
    const third = await tick(log, rows, EMPTY_RUN_STATE(SEED))
    expect(third.changed).toBe(true)
    expect(third.state.heldRows ?? []).toHaveLength(0)
    expect(third.starts).toEqual(['codex-row'])
    await log.close()
  })

  it('never holds a Claude row, whatever the cwd', async () => {
    config()
    const log = await freshLog('claude-only')
    const { changed, starts } = await tick(log, [claudeRow('claude-row', repo)], EMPTY_RUN_STATE(SEED))
    expect(changed).toBe(false)
    expect(starts).toEqual(['claude-row'])
    await log.close()
  })

  it('reads no config for a queue with no Codex row', async () => {
    const log = await freshLog('no-codex')
    const state = await log.replay({ ...EMPTY_RUN_STATE(SEED), queue: [claudeRow('c', repo)], phase: 'dispatching' })
    let read = 0
    const changed = await gateCodexTrust({ state, log, folder, configFile, now: NOW, readProjects: async () => { read += 1; return null } })
    expect(changed).toBe(false)
    expect(read).toBe(0)
    await log.close()
  })

  it('holds every row when config.toml is missing, and says so', async () => {
    const log = await freshLog('no-file')
    const missing = join(scratch, 'nowhere', 'config.toml')
    const state = await log.replay({ ...EMPTY_RUN_STATE(SEED), queue: [codexRow('codex-row', repo)], phase: 'dispatching' })
    expect(await gateCodexTrust({ state, log, folder, configFile: missing, now: NOW })).toBe(true)
    const after = await log.replay({ ...EMPTY_RUN_STATE(SEED), queue: [codexRow('codex-row', repo)], phase: 'dispatching' })
    expect(after.heldRows?.[0]?.why).toContain('no config file')
    await log.close()
  })

})

describe('gateCodexTrust over real git layouts', () => {
  type Case = { readonly name: string; readonly table: () => readonly (readonly [string, string])[]; readonly cwd: () => string; readonly held: boolean }
  const cases: readonly Case[] = [
    { name: 'a linked worktree of a trusted repo', table: () => [[repo, 'trusted']], cwd: () => worktree, held: false },
    { name: 'a subdirectory of a trusted repo', table: () => [[repo, 'trusted']], cwd: () => join(repo, 'src', 'deep'), held: false },
    { name: 'an exact untrusted entry under a trusted root', table: () => [[repo, 'trusted'], [join(repo, 'src'), 'untrusted']], cwd: () => join(repo, 'src'), held: true },
    { name: 'a repo under a trusted plain parent', table: () => [[join(scratch, 'projects'), 'trusted']], cwd: () => parentRepo, held: true },
    { name: 'a submodule of a trusted repo', table: () => [[parentRepo, 'trusted']], cwd: () => submodule, held: true },
  ]
  for (const { name, table, cwd, held } of cases) {
    it(`${held ? 'holds' : 'starts'} ${name}`, async () => {
      config(...table())
      const log = await freshLog(`case-${name.replaceAll(' ', '-')}`)
      const { state, starts } = await tick(log, [codexRow('codex-row', cwd())], EMPTY_RUN_STATE(SEED))
      expect((state.heldRows ?? []).length === 1).toBe(held)
      expect(starts).toEqual(held ? [] : ['codex-row'])
      await log.close()
    })
  }

  it('leaves a row held for another reason to the gate that holds it', async () => {
    config()
    const log = await freshLog('other-hold')
    const row = codexRow('codex-row', repo)
    const seeded: RunState = { ...EMPTY_RUN_STATE(SEED), heldRows: [{ task: row.id, cwd: repo, file: repo, why: 'disk-low' }] }
    const state = await log.replay({ ...seeded, queue: [row], phase: 'dispatching' })
    expect(await gateCodexTrust({ state, log, folder, configFile, now: NOW })).toBe(false)
    await log.close()
  })
})
