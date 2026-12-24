import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { installFixture } from '../../../apps/cli/test/install-fixture.js'
import { init } from '../../../apps/cli/src/install.js'
import { HARNESSES, readConfig } from '../../../apps/cli/src/install-config.js'
import { preamble } from '../../../apps/cli/src/preamble.js'
import { upgrade } from '../../../apps/cli/src/upgrade.js'
import { writeSkills } from '../../../apps/cli/src/skills.js'
import { taskPromptText } from '../../../apps/daemon/src/task-prompt.js'
import { idlePoolWake, queueEmptySlots } from '../../../apps/daemon/src/desk-prompts.js'
import { mapAdoptedRow } from '../../../apps/cli/src/adopted-row.js'
import { runPromptWake } from '../../../apps/daemon/src/run-prompts.js'
import type { EventLog } from '../../store/src/event-log.js'
import { EMPTY_RUN_STATE, costPerPoint, instant, mins, percent, zone } from '../src/index.js'
import { promptFor, render } from '../src/prompt.js'
import { deskRoleBounds, runnerRoleBounds, taskRoleBounds } from '../src/roles.js'

type Fixture = Awaited<ReturnType<typeof installFixture>>

const fixtures: Fixture[] = []
afterEach(async () => { for (const fixture of fixtures.splice(0)) await fixture.close() })

/** `positronic init` into a scratch home and instance folder, with every outside tool stubbed. */
async function installed(): Promise<Fixture> {
  const fixture = await installFixture()
  fixtures.push(fixture)
  const result = await init([], fixture.ask(), fixture.home, fixture.run, fixture.pkg, '24.0.0', {})
  expect(result.stderr).toBe('')
  expect(result.code).toBe(0)
  return fixture
}

const contract = (fixture: Fixture, name = 'nova'): string => join(fixture.home, '.agents/skills', `roles-${name}`, 'SKILL.md')
const sent = (fixture: Fixture, agent: string): string =>
  fixture.calls.filter((call) => call.includes('prompt') && call.includes(agent)).map((call) => call.at(-1)).join('\n')

/** Every role contract file under the home, with its bytes and modification time. */
async function snapshot(root: string): Promise<Record<string, string>> {
  const found: Record<string, string> = {}
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.parentPath.endsWith('/skills/roles-nova')) continue
    const path = join(entry.parentPath, entry.name)
    found[path] = `${(await stat(path)).mtimeMs} ${await readFile(path, 'utf8')}`
  }
  return found
}

/** The row of the contract's table for one role. */
const row = (text: string, role: string): string =>
  text.split('\n').find((line) => line.startsWith(`| ${role} |`)) ?? ''

describe('a fresh install ships the role contract', () => {
  it('writes it into every skill folder beside the contact skill', async () => {
    const fixture = await installed()
    const config = await readConfig(fixture.folder)
    for (const folder of [join(fixture.home, '.agents/skills'), ...HARNESSES.map((harness) => join(config.roots[harness], 'skills'))]) {
      expect(await readFile(join(folder, 'roles-nova/SKILL.md'), 'utf8'), folder).toContain('name: roles-nova')
      expect(await readFile(join(folder, 'asking-nova/SKILL.md'), 'utf8'), folder).toContain('name: asking-nova')
    }
  })

  it('names the six roles, what each owns, and who asks whom', async () => {
    const fixture = await installed()
    const text = await readFile(contract(fixture), 'utf8')
    expect(row(text, 'Desk')).toContain('decides, and talks to the person')
    expect(row(text, 'Planner')).toContain('fills a lane queue against the usage pools and the backlog')
    expect(row(text, 'Runner')).toContain('run state only: stop, restart, caps, set a row aside, open a gate')
    expect(row(text, 'Builder')).toContain('writes code')
    expect(row(text, 'Reviewer')).toContain('reviews and merges')
    expect(row(text, 'Desk subagent')).toContain('one conclusion')
    expect(text).toContain('`asking-nova` skill')
    expect(text).toContain('herdr --session nova agent prompt nova-runner')
    expect(text).toContain(`positronic handoff '${fixture.folder}' --ask`)
    expect(text).toContain(`Read ${fixture.folder}/CAPABILITIES.md for`)
    expect(text).not.toMatch(/@[A-Z_]+@/)
  })

  it('shows a planner a lane row the daemon takes', async () => {
    const fixture = await installed()
    const text = await readFile(contract(fixture), 'utf8')
    const example = JSON.parse(/```json\n([\s\S]*?)```/.exec(text)?.[1] ?? 'null') as unknown[]
    expect(example).toHaveLength(1)
    expect(mapAdoptedRow(example[0], { folder: fixture.folder, home: fixture.home, done: new Set() })).toHaveProperty('row')
  })

  it('tells the chat agent in its first prompt and in the instance rules', async () => {
    const fixture = await installed()
    expect(sent(fixture, 'nova')).toContain(deskRoleBounds('nova'))
    const rules = await readFile(join(fixture.folder, 'AGENTS.md'), 'utf8')
    expect(rules).toContain('roles-<instance name>')
    expect(rules).toContain('never to the runner')
  })

  it('changes nothing the second time', async () => {
    const fixture = await installed()
    const config = await readConfig(fixture.folder)
    const before = await snapshot(fixture.home)
    expect(Object.keys(before).length).toBeGreaterThan(0)
    await new Promise((resolve) => setTimeout(resolve, 20))
    const kept: string[] = []
    await writeSkills(config, fixture.home, {}, fixture.pkg, kept)
    const result = await upgrade(fixture.folder, fixture.home, {}, true, fixture.pkg, fixture.run)
    expect(result.code).toBe(0)
    expect(kept).toEqual([])
    expect(await snapshot(fixture.home)).toEqual(before)
  })
})

describe('each role learns its bounds where it starts', () => {
  it("the runner's text refuses planning and names the planner route", async () => {
    const fixture = await installed()
    const config = await readConfig(fixture.folder)
    const prompt = preamble(config, undefined, 'run-pane')
    expect(prompt).toContain(runnerRoleBounds('nova'))
    expect(prompt).toMatch(/Refuse a planning job/)
    expect(prompt).toContain('Planning goes to a planner')
    expect(prompt).toContain('`asking-nova` skill')
    expect(prompt).not.toContain('Build the requested outcome')
    expect(await readFile(contract(fixture), 'utf8')).toMatch(/runner refuses a planning job/i)
  })

  it("the daemon's lane wake, which a scheduled lane sends, carries the runner's bounds", async () => {
    const state = EMPTY_RUN_STATE({
      zone: zone('America/New_York'), rate: costPerPoint(0.39), ceiling: percent(85), deadline: instant(1_800_000_000_000),
      concurrency: 1, idleSpan: mins(20), refill: true, recapWait: mins(10),
    })
    const log = { replay: async () => state, append: async () => undefined } as unknown as EventLog
    const prompts: string[] = []
    const wake = runPromptWake({
      log, seed: state, clock: () => 1_799_000_000_000, name: 'nova',
      context: { folder: '/work/nova', lane: 'night', controlDir: '/work/control', recapPath: '/work/recap.json', role: runnerRoleBounds('nova') },
      send: async (_kind, text) => { prompts.push(text); return 'nova-runner' },
    })
    for (const kind of ['midnight-wake', 'noon-wake', 'lane-wake', 'feed-queue'] as const) await wake(kind)
    expect(prompts).toHaveLength(4)
    for (const prompt of prompts.slice(0, 3)) expect(prompt).toContain(runnerRoleBounds('nova'))
    // A later prompt of the same run does not repeat it.
    expect(prompts[3]).not.toContain(runnerRoleBounds('nova'))
  })

  it('an empty queue sends the runner to ask for a planner, not to add rows', () => {
    const state = EMPTY_RUN_STATE({
      zone: zone('America/New_York'), rate: costPerPoint(0.39), ceiling: percent(85), deadline: instant(1_800_000_000_000),
      concurrency: 1, idleSpan: mins(20), refill: true, recapWait: mins(10),
    })
    const slots = queueEmptySlots(state, { folder: '/work/nova', lane: 'night', controlDir: '/work/control' }, 'run-1')
    const rendered = render(promptFor('queue-empty'), slots)
    const text = `${rendered.body}\n${rendered.directive}`
    expect(text).toContain('ask the desk for a planner')
    expect(text).toContain('add no rows yourself')
    expect(text).not.toMatch(/add work|before you add rows|size new rows against a figure you read/)
  })

  it('an idle pool makes its helper the planner for that ask, and ends no run', async () => {
    const state = EMPTY_RUN_STATE({
      zone: zone('America/New_York'), rate: costPerPoint(0.39), ceiling: percent(85), deadline: instant(1_800_000_000_000),
      concurrency: 1, idleSpan: mins(20), refill: true, recapWait: mins(10),
    })
    const log = { replay: async () => state, append: async () => undefined } as unknown as EventLog
    const bodies: string[] = []
    await idlePoolWake({
      log, seed: state, clock: () => 1_799_000_000_000, run: 'run-1', name: 'nova',
      context: { folder: '/work/nova', lane: 'night', controlDir: '/work/control' },
      send: async (body) => { bodies.push(body); return 'nova-helper-queue-empty' },
    })('codex')
    expect(bodies).toHaveLength(1)
    expect(bodies[0]).toContain('you are a planner')
    expect(bodies[0]).toContain('`roles-nova` skill')
    expect(bodies[0]).toContain('Add rows that name it')
    expect(bodies[0]).toContain('write no `stop` control file')
    expect(bodies[0]).not.toMatch(/add no rows|ask the desk for a planner|If no work is coming/)
  })

  it('the desk text hands planning to a planner and run state to the runner', async () => {
    const prompt = preamble({ name: 'nova', folder: '/work/nova' } as never, undefined, 'chat-pane')
    expect(prompt).toContain(deskRoleBounds('nova'))
    expect(prompt).toContain('planner')
    expect(prompt).toContain('`nova-runner`')
    expect(prompt).not.toContain('Build the requested outcome')
  })

  it('a task agent is told it never changes run state', async () => {
    const bounds = taskRoleBounds('nova')
    expect(bounds).toMatch(/never change run state/i)
    expect(bounds).toContain('builder writes code')
    expect(bounds).toContain('reviewer reviews and merges')
    expect(bounds).toContain('planner fills a lane queue')
    expect(preamble({ name: 'nova', folder: '/work/nova' } as never)).toContain(bounds)
    expect(await taskPromptText('Do it.', {}, '/work/nova', { role: bounds }, 'walk-row'))
      .toBe(`${bounds}\n\nYou are the agent for task walk-row.\n\nDo it.`)
    expect(await taskPromptText('Do it.', {}, '/work/nova', { task: 'Contract.', role: bounds }, 'walk-row'))
      .toBe(`Contract.\n\n${bounds}\n\nYou are the agent for task walk-row.\n\nDo it.`)
  })
})

describe("an instance's own edits", () => {
  it('upgrade keeps an edited copy, refreshes an unedited one and says which it kept', async () => {
    const fixture = await installed()
    const config = await readConfig(fixture.folder)
    const mine = contract(fixture)
    const untouched = join(config.roots.claude, 'skills/roles-nova/SKILL.md')
    const edited = `${await readFile(mine, 'utf8')}\nMy own rule.\n`
    await writeFile(mine, edited)
    const template = join(fixture.pkg, 'skills/roles-instance/SKILL.md')
    await writeFile(template, `${await readFile(template, 'utf8')}\nA newer release line.\n`)

    const result = await upgrade(fixture.folder, fixture.home, {}, true, fixture.pkg, fixture.run)

    expect(await readFile(mine, 'utf8')).toBe(edited)
    expect(await readFile(untouched, 'utf8')).toContain('A newer release line.')
    expect(result.stdout).toContain(`Kept your changed role contract: ${mine}`)
    expect(result.stdout).not.toContain(`Kept your changed contact skill: ${mine}`)
  })

  it('a rename removes an untouched old contract and keeps a changed one', async () => {
    const fixture = await installed()
    const config = await readConfig(fixture.folder)
    const mine = contract(fixture)
    await writeFile(mine, `${await readFile(mine, 'utf8')}\nMy own rule.\n`)
    config.name = 'renamed'
    await writeSkills(config, fixture.home, {}, fixture.pkg)
    await expect(readFile(mine, 'utf8')).resolves.toContain('My own rule.')
    await expect(readFile(join(config.roots.claude, 'skills/roles-nova/SKILL.md'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(contract(fixture, 'renamed'), 'utf8')).toContain('name: roles-renamed')
  })

  it('a hand-written contract in the way is left as it is', async () => {
    const fixture = await installFixture()
    fixtures.push(fixture)
    await mkdir(join(fixture.home, '.agents/skills/roles-nova'), { recursive: true })
    await writeFile(contract(fixture), 'mine\n')
    const result = await init([], fixture.ask(), fixture.home, fixture.run, fixture.pkg, '24.0.0', {})
    expect(result.stdout).toContain(`Kept your changed role contract: ${contract(fixture)}`)
    expect(await readFile(contract(fixture), 'utf8')).toBe('mine\n')
  })

  it('a release without the contract stops the install', async () => {
    const fixture = await installFixture()
    fixtures.push(fixture)
    await rm(join(fixture.pkg, 'skills/roles-instance'), { recursive: true, force: true })
    const result = await init([], fixture.ask(), fixture.home, fixture.run, fixture.pkg, '24.0.0', {})
    expect(result.stderr).toContain('Release role contract missing')
  })
})
