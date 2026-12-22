import { execFileSync } from 'node:child_process'
import { cp, mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { agyAdapter } from '../../../packages/deciding/src/adapters/agy.js'
import { herdrTaskRuntime } from '../src/herdr-task.js'
import type { InstallConfig } from '../src/install-config.js'
import type { HerdrRun } from '@positronic/runtime'
import { inventoryQueues, readQueueFolder } from '../src/adopt-queues.js'

const fixture = fileURLToPath(new URL('./fixtures/adopt-directory-queue', import.meta.url))
const cli = fileURLToPath(new URL('../src/bin.ts', import.meta.url))
const tsx = fileURLToPath(new URL('../../../node_modules/.bin/tsx', import.meta.url))

const agy = { kind: 'agy', model: 'gemini-4-hydrogen-high', effort: 'high', pool: 'agy' }
const codex = { kind: 'codex', model: 'gpt-6-luna', effort: 'high', pool: 'codex', waitMinutes: 0 }
const rows = [
  { name: 'cs-voice-page', agent: agy, pools: ['agy'], stay_on_pool: true },
  { name: 'rx-m0-agyevents', agent: [{ kind: 'claude', model: 'claude-sonnet-5-5', effort: 'high', pool: 'claude', waitMinutes: 0 }, codex, agy], pools: ['claude', 'codex', 'agy'] },
  { name: 'rx-m0-agyhead', agent: [agy, codex, { kind: 'claude', model: 'claude-sonnet-5-5', effort: 'high', pool: 'claude' }], pools: ['agy', 'codex', 'claude'] },
  { name: 'rx-m0-codex-agy-run', agent: [codex, { ...agy, waitMinutes: 0 }, { kind: 'claude', model: 'claude-sonnet-5-5', effort: 'high', pool: 'claude' }], pools: ['codex', 'agy', 'claude'] },
  { name: 'rx-m0-scanindex', agent: [codex, { ...agy, waitMinutes: 0 }, { kind: 'claude', model: 'claude-sonnet-5-5', effort: 'high', pool: 'claude' }], pools: ['codex', 'agy', 'claude'] },
  { name: 'rx-m0-apidts', agent: [agy, { ...codex, waitMinutes: 0 }, { kind: 'claude', model: 'claude-sonnet-5-5', effort: 'high', pool: 'claude' }], pools: ['agy', 'codex', 'claude'] },
].map((row) => ({
  ...row, class: 'code', brief: `queue/briefs/${row.name}.md`, plan_minutes: 50,
  budget_minutes: 80, cwd: '/tmp/agy-fixture', kind: 'sprint',
}))

let scratch = ''
afterEach(async () => { vi.unstubAllEnvs(); if (scratch !== '') await rm(scratch, { recursive: true, force: true }); scratch = '' })

describe('init --adopt queue preservation', () => {
  it('runs init --adopt and keeps six real agy row shapes, including agy-first and mixed chains', async () => {
    scratch = await mkdtemp(join(tmpdir(), 'positronic-agy-adopt-'))
    const instance = join(scratch, 'instance')
    const backup = join(scratch, 'backup')
    await cp(fixture, instance, { recursive: true })
    await cp(fixture, backup, { recursive: true })
    const queuePath = join(instance, 'queue', 'night', 'tasks.json')
    const original = JSON.parse(await readFile(queuePath, 'utf8')) as unknown[]
    const queueText = `${JSON.stringify([...original, ...rows], null, 2)}\n`
    await writeFile(queuePath, queueText)
    await writeFile(join(backup, 'queue', 'night', 'tasks.json'), queueText)
    const home = join(scratch, 'home')
    const output = execFileSync(tsx, [cli, 'init', '--adopt', instance, '--backup', backup, '--dry-run'], {
      encoding: 'utf8', timeout: 60_000, env: { ...process.env, HOME: home, XDG_STATE_HOME: join(scratch, 'state') },
    })
    expect(output).toContain('queue row cs-voice-page: lane night')
    expect(output).toContain('queue row rx-m0-apidts: lane night')
    const inventory = await inventoryQueues(instance, ['morning', 'night', 'noon'])
    expect(inventory.problems).toEqual([])
    const read = await readQueueFolder(instance, 'night')
    const loaded = read.flatMap((file) => 'items' in file ? file.items : []) as typeof rows
    const agyRows = loaded.filter((row) => (row.agent === undefined ? [] : Array.isArray(row.agent) ? row.agent : [row.agent]).some((link) => link.kind === 'agy'))
    expect(agyRows).toHaveLength(6)
    for (const row of agyRows) {
      const links = row.agent === undefined ? [] : Array.isArray(row.agent) ? row.agent : [row.agent]
      expect(links).toContainEqual(expect.objectContaining(agy))
      expect(row.pools).toEqual(expect.arrayContaining(['agy']))
    }
    const mixed = loaded.find((row) => row.name === 'rx-m0-agyhead')?.agent
    expect(Array.isArray(mixed) ? mixed[0] : null).toEqual(agy)
    expect(Array.isArray(mixed) ? mixed[1] : null).toEqual(codex)
  })
})

describe('agy start', () => {
  it('registers trust and waits for the auto-mode footer after starting the pane', async () => {
    scratch = await mkdtemp(join(tmpdir(), 'positronic-agy-start-'))
    const home = join(scratch, 'home')
    const folder = join(scratch, 'instance')
    const cwd = join(scratch, 'task')
    await mkdir(folder, { recursive: true })
    await mkdir(cwd, { recursive: true })
    vi.stubEnv('HOME', home)
    const calls: string[][] = []
    const run: HerdrRun = (_program, args) => {
      calls.push([...args])
      if (args.includes('workspace') && args.includes('create')) return JSON.stringify({ result: { workspace: { workspace_id: 'workspace-1' }, root_pane: { pane_id: 'pane-1' } } })
      if (args.includes('agent') && args.includes('list')) return JSON.stringify({ result: { agents: [] } })
      return '{}'
    }
    const config = {
      name: 'test', folder, session: 'test', chat: { harness: 'agy' }, tasks: { harnesses: ['agy'] },
      lanes: [], recall: false, seeds: { rate: 1, ceiling: 1 }, roots: { agy: join(home, '.gemini', 'antigravity-cli') },
      scope: { repos: [folder], recall: join(folder, 'recall'), vault: join(folder, 'vault') },
    } as unknown as InstallConfig
    const adapter = agyAdapter({ launch: herdrTaskRuntime(config, run).launch })
    await adapter.start({ name: 'agy-task', model: 'gemini-4-hydrogen-low', args: [], cwd })
    const startAt = calls.findIndex((args) => args.includes('agent') && args.includes('start'))
    const pollAt = calls.findIndex((args) => args.includes('pane') && args.includes('wait-output'))
    expect(startAt).toBeGreaterThanOrEqual(0)
    expect(calls[startAt]?.slice(-5)).toEqual(['--', '--mode', 'auto', '--model', 'gemini-4-hydrogen-low'])
    expect(pollAt).toBeGreaterThan(startAt)
    const poll = calls[pollAt]!
    const pattern = poll[poll.indexOf('--regex') + 1] ?? ''
    // herdr reads Rust regex syntax; JavaScript takes the same pattern with the flag outside.
    expect(pattern.startsWith('(?i)')).toBe(true)
    expect(new RegExp(pattern.slice('(?i)'.length), 'i').test('Auto mode: edits & safe commands auto-approved')).toBe(true)
    expect(JSON.parse(await readFile(join(home, '.gemini', 'antigravity-cli', 'settings.json'), 'utf8'))).toEqual({
      agentMode: 'auto',
      trustedWorkspaces: [await realpath(cwd)],
    })
    vi.unstubAllEnvs()
  })
})
