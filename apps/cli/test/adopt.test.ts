import { execFileSync } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { AdoptOptions } from '../src/adopt.js'
import { adopt, inventory } from '../src/adopt.js'
import { hashes } from '../src/adoption-safety.js'
import { readInstanceList } from '../src/instance-list.js'

const fixture = fileURLToPath(new URL('./fixtures/adopt', import.meta.url))
const legacyFixture = fileURLToPath(new URL('./fixtures/adopt-legacy', import.meta.url))
const box = { root: '', home: '' }

type Legacy = {
  agent: { model: string }
  lanes: { noon: { cron: string }; midnight: { cron?: string; until: string | null; refill: boolean; concurrency?: number; pools?: Record<string, number> } }
  pools: Record<string, Record<string, unknown>>
}

/** A scratch home and state folder; the untouched fixture is the verified backup. */
const options = (backup = fixture): AdoptOptions => ({ home: box.home, env: { XDG_STATE_HOME: join(box.home, 'state') }, backup })

beforeEach(async () => {
  box.home = await mkdtemp(join(tmpdir(), 'positronic-adopt-home-'))
  box.root = await mkdtemp(join(tmpdir(), 'positronic-adopt-'))
  await cp(fixture, box.root, { recursive: true })
})

afterEach(async () => {
  await rm(box.root, { recursive: true, force: true })
  await rm(box.home, { recursive: true, force: true })
})

describe('adoption inventory', () => {
  it('inventories config, queue, vault, engine state, skills, and the release marker', async () => {
    const findings = await inventory(box.root)

    expect(findings).toEqual([
      { item: 'config', path: 'positronic.config.json', present: true },
      { item: 'legacy config', path: 'assistant.config.json', present: false },
      { item: 'queue', path: 'queue.json', present: true },
      { item: 'skills', path: 'skills', present: true },
      { item: 'vault', path: 'vault', present: false },
      { item: 'engine state', path: 'var', present: true },
      { item: 'release marker', path: '.positronic-version', present: false },
    ])
  })
})

describe('adopt', () => {
  it('adopts an instance with no release marker and records the release', async () => {
    const result = await adopt(box.root, '1.2.3', options())

    expect(result.adopted).toBe(true)
    expect(result.findings.at(-1)).toEqual({ item: 'release marker', path: '.positronic-version', present: false })
    expect(await readFile(join(box.root, '.positronic-version'), 'utf8')).toBe('1.2.3\n')
  })

  it('refuses a bad config and names the invalid field', async () => {
    await writeFile(join(box.root, 'positronic.config.json'), JSON.stringify({ name: 'Bad Name' }))

    await expect(adopt(box.root, '1.2.3', options())).rejects.toThrow('name')
    await expect(readdir(box.root)).resolves.not.toContain('.positronic-version')
  })

  it('leaves an already adopted instance unchanged', async () => {
    await adopt(box.root, '1.2.3', options())
    const markerPath = join(box.root, '.positronic-version')
    const before = await readFile(markerPath, 'utf8')

    const result = await adopt(box.root, '1.2.3', options())

    expect(result.adopted).toBe(false)
    expect(await readFile(markerPath, 'utf8')).toBe(before)
  })

  it('dry run reports the same findings and writes nothing', async () => {
    const dryRun = await adopt(box.root, '1.2.3', { ...options(), dryRun: true })
    await expect(readdir(box.home)).resolves.toEqual([])
    const realRun = await adopt(box.root, '1.2.3', options())

    expect(dryRun.findings).toEqual(realRun.findings)
    expect(dryRun.output).toBe(realRun.output)
    expect(dryRun.adopted).toBe(false)
  })

  it('refuses adoption when a vault file differs from the backup', async () => {
    await mkdir(join(box.root, 'vault'), { recursive: true })
    await writeFile(join(box.root, 'vault/note.md'), 'Changed vault content.\n')

    await expect(adopt(box.root, '1.2.3', options())).rejects.toThrow('vault inventory/hash mismatch')
    await expect(readdir(box.root)).resolves.not.toContain('.positronic-version')
  })

  it('refuses a malformed final engine log record even when its backup hash agrees', async () => {
    const backup = join(box.home, 'backup')
    await cp(fixture, backup, { recursive: true })
    const log = join('var', 'runs', 'run-one', 'log.jsonl')
    for (const folder of [box.root, backup]) {
      const path = join(folder, log)
      const contents = await readFile(path)
      await writeFile(path, Buffer.concat([contents, Buffer.from('{malformed committed record}\n')]))
    }

    await expect(adopt(box.root, '1.2.3', options(backup))).rejects.toThrow('log replay dropped a malformed record')
    await expect(readdir(box.root)).resolves.not.toContain('.positronic-version')
  })

  it('claims and registers the adopted instance in machine state', async () => {
    const backup = join(box.home, 'backup')
    await cp(fixture, backup, { recursive: true })
    for (const folder of [box.root, backup]) {
      const path = join(folder, 'positronic.config.json')
      const config = JSON.parse(await readFile(path, 'utf8')) as {
        folder: string
        scope: { repos: string[]; recall: string; vault: string }
      }
      config.folder = box.root
      config.scope = { repos: [box.root], recall: join(box.root, 'recall'), vault: join(box.root, 'vault') }
      await writeFile(path, JSON.stringify(config))
    }

    const result = await adopt(box.root, '1.2.3', options(backup))
    const list = await readInstanceList(box.home, { XDG_STATE_HOME: join(box.home, 'state') })

    expect(result.adopted).toBe(true)
    expect(list.instances).toEqual([expect.objectContaining({ name: 'sample', folder: box.root })])
  })
})

describe('adopt and the instance repository', () => {
  it('adoption leaves .git byte for byte unchanged and preserves HEAD and origin', async () => {
    // The instance is already a git repository with a remote; adoption must leave `.git` byte for byte.
    const env = { PATH: process.env['PATH'], HOME: box.home, XDG_CONFIG_HOME: join(box.home, '.config'), GIT_CONFIG_NOSYSTEM: '1' }
    const git = (...args: string[]) => execFileSync('git', ['-C', box.root, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
    git('init', '--quiet')
    git('remote', 'add', 'origin', 'https://example.test/instance.git')
    git('add', '.')
    git('commit', '--quiet', '--no-gpg-sign', '-m', 'Instance before adoption')
    const head = git('rev-parse', 'HEAD')
    const before = await hashes(join(box.root, '.git'))

    const result = await adopt(box.root, '1.2.3', options())

    expect(result.adopted).toBe(true)
    expect(await hashes(join(box.root, '.git'))).toEqual(before)
    expect(git('rev-parse', 'HEAD')).toBe(head)
    expect(git('remote', 'get-url', 'origin')).toBe('https://example.test/instance.git')
    expect(git('status', '--porcelain')).toBe('?? .positronic-version')
  })
})

describe('adopt a legacy install', () => {
  beforeEach(async () => {
    await rm(box.root, { recursive: true, force: true })
    await cp(legacyFixture, box.root, { recursive: true })
  })

  it('maps the legacy config with no release marker and keeps the original for rollback', async () => {
    const original = await readFile(join(box.root, 'assistant.config.json'), 'utf8')

    const result = await adopt(box.root, '1.2.3', options(legacyFixture))

    expect(result.adopted).toBe(true)
    expect(await readFile(join(box.root, 'assistant.config.json'), 'utf8')).toBe(original)
    expect(JSON.parse(await readFile(join(box.root, 'positronic.config.json'), 'utf8'))).toEqual({
      name: 'sample',
      folder: box.root,
      session: 'sample',
      chat: { harness: 'claude' },
      run: { model: 'claude-opus-5-6', effort: 'high' },
      tasks: { harnesses: ['claude', 'codex'] },
      lanes: [
        { name: 'midnight', at: '00:00', until: '08:00', refill: true, concurrency: 1, on: false },
        { name: 'noon', at: '12:30', concurrency: 3, on: false },
      ],
      recall: false,
      seedCeilingVersion: 1,
      seeds: { rate: 1, ceiling: 85 },
      roots: Object.fromEntries(['claude', 'cursor', 'copilot', 'codex', 'pi', 'opencode', 'agy'].map(h => [h, join(box.home, '.config', 'positronic', 'sample', h)])),
      integrations: [
        { name: 'claude', harness: 'claude', modelFamilies: ['opus-model'] },
        { name: 'codex', harness: 'codex', modelFamilies: ['codex-model'] },
      ],
      scope: { repos: [box.root, '/neutral/sample'], recall: join(box.root, 'recall'), vault: join(box.root, 'vault') },
      pools: { claude: { concurrency: 2 } },
    })
    expect(result.unmapped).toEqual(expect.arrayContaining(['budget.windowCeilingPct', 'models.local.model']))
    expect(result.unmapped).not.toContain('pools.claude.concurrency')
    expect(result.unmapped).not.toContain('lanes.noon.concurrency')
    expect(result.unmapped.filter(field => field.endsWith('.refill'))).toEqual([])
    expect(result.output).toContain('unmapped assistant.config.json field: budget.windowCeilingPct\n')
    expect(await readFile(join(box.root, '.positronic-version'), 'utf8')).toBe('1.2.3\n')
  })

  it('dry run maps the legacy config without writing it', async () => {
    const result = await adopt(box.root, '1.2.3', { ...options(legacyFixture), dryRun: true })

    expect(result.unmapped).toContain('budget.windowCeilingPct')
    await expect(readdir(box.root)).resolves.not.toContain('positronic.config.json')
    await expect(readdir(box.root)).resolves.not.toContain('.positronic-version')
  })

  it.each([
    { field: 'lanes.noon.cron', edit: (config: Legacy) => { config.lanes.noon.cron = '0 12 * * 1' } },
    { field: 'agent.model', edit: (config: Legacy) => { config.agent.model = 'local-model' } },
    { field: 'lanes.midnight.refill', edit: (config: Legacy) => { config.lanes.midnight.until = null } },
    { field: 'pools.claude.concurrency', edit: (config: Legacy) => { config.pools['claude'] = { concurrency: 0 } } },
    { field: 'lanes.midnight.concurrency', edit: (config: Legacy) => { config.lanes.midnight.concurrency = 0 } },
    { field: 'lanes.midnight.pools.codex', edit: (config: Legacy) => { config.lanes.midnight.pools = { claude: 2, codex: 1.5 } } },
  ])('refuses a legacy config it cannot map faithfully: $field', async ({ field, edit }) => {
    const path = join(box.root, 'assistant.config.json')
    const config = JSON.parse(await readFile(path, 'utf8')) as Legacy
    edit(config)
    await writeFile(path, JSON.stringify(config))

    await expect(adopt(box.root, '1.2.3', options(legacyFixture))).rejects.toThrow(field)
    await expect(readdir(box.root)).resolves.not.toContain('positronic.config.json')
    await expect(readdir(box.root)).resolves.not.toContain('.positronic-version')
  })
})

describe('adopt carries legacy pools and refill', () => {
  beforeEach(async () => {
    await rm(box.root, { recursive: true, force: true })
    await cp(legacyFixture, box.root, { recursive: true })
  })

  it('carries pool concurrency, pool budgets, and a refilling lane with its until cutoff', async () => {
    const path = join(box.root, 'assistant.config.json')
    const config = JSON.parse(await readFile(path, 'utf8')) as Legacy
    const budget = { shape: 'window', ceilingPct: 95, pace: 'none', reader: { command: ['python3', 'scripts/pacing.py', '--pool', 'codex', '--budget'] } }
    config.pools = {
      claude: { concurrency: 2, budget: { shape: 'window', ceilingPct: 95 }, agent: { permissionMode: 'auto' } },
      codex: { concurrency: 2, budget },
      spare: { concurrency: 1, models: ['spare-model'] },
    }
    config.lanes.midnight = { cron: '0 0 * * *', until: '07:00', refill: true, concurrency: 8, pools: { claude: 8, codex: 2 } }
    await writeFile(path, JSON.stringify(config))
    const backup = join(box.home, 'backup')
    await cp(box.root, backup, { recursive: true })

    const result = await adopt(box.root, '1.2.3', options(backup))
    const written = JSON.parse(await readFile(join(box.root, 'positronic.config.json'), 'utf8')) as { pools: unknown; lanes: unknown[] }

    expect(written.pools).toEqual({
      claude: { concurrency: 2, budget: { shape: 'window', ceilingPct: 95 }, agent: { permissionMode: 'auto' } },
      codex: { concurrency: 2, budget },
      spare: { concurrency: 1, models: ['spare-model'] },
    })
    expect(written.lanes).toContainEqual({ name: 'midnight', at: '00:00', until: '07:00', refill: true, concurrency: 8, poolCaps: { claude: 8, codex: 2 }, on: false })
    expect(result.unmapped).not.toContain('pools.spare.models')
    expect(result.unmapped.filter(field => field.startsWith('pools.claude.agent'))).toEqual([])
    expect(result.unmapped.filter(field => /^pools\.[^.]+\.(?:concurrency|budget)|^lanes\.[^.]+\.(?:concurrency|pools)|\.refill$/.test(field))).toEqual([])
    expect(result.output).not.toContain('field: pools.codex.budget')
  })
})

/** The lanes and pool seats of the instance this adopt serves (its config on 2 December 2026). */
const liveLanes = {
  night: { cron: '30 20 * * *', until: '07:00', concurrency: 8, refill: true, pools: { claude: 8, codex: 2, agy: 1 } },
  morning: { cron: '0 8 * * *', until: '10:30', concurrency: 5, refill: false, pools: { claude: 2, codex: 2, agy: 1 } },
  daily: { cron: '0 11 * * *', until: '19:30', concurrency: 5, refill: true, pools: { claude: 5, codex: 2, agy: 1 } },
}
const livePools = { codex: { concurrency: 4 }, claude: { concurrency: 8 }, agy: { concurrency: 2 } }

describe('adopt carries lane concurrency and lane pools', () => {
  beforeEach(async () => {
    await rm(box.root, { recursive: true, force: true })
    await cp(legacyFixture, box.root, { recursive: true })
  })

  it('gives each adopted lane its concurrency and per-pool caps, so the night lane holds eight tasks', async () => {
    const path = join(box.root, 'assistant.config.json')
    const config = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>
    config['lanes'] = liveLanes
    config['pools'] = livePools
    await writeFile(path, JSON.stringify(config))
    const backup = join(box.home, 'backup')
    await cp(box.root, backup, { recursive: true })

    const result = await adopt(box.root, '1.2.3', options(backup))
    const written = JSON.parse(await readFile(join(box.root, 'positronic.config.json'), 'utf8')) as { lanes: unknown[] }

    expect(written.lanes).toEqual([
      { name: 'night', at: '20:30', until: '07:00', refill: true, concurrency: 8, poolCaps: { claude: 8, codex: 2, agy: 1 }, on: false },
      { name: 'morning', at: '08:00', until: '10:30', concurrency: 5, poolCaps: { claude: 2, codex: 2, agy: 1 }, on: false },
      { name: 'daily', at: '11:00', until: '19:30', refill: true, concurrency: 5, poolCaps: { claude: 5, codex: 2, agy: 1 }, on: false },
    ])
    expect(result.unmapped.filter(field => field.startsWith('lanes.'))).toEqual([])
  })

  it('carries the task preamble (the done contract), the named fragments and the skill map, and leaves an empty preamble unmapped', async () => {
    const path = join(box.root, 'assistant.config.json')
    const config = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>
    config['prompts'] = {
      preamble: { task: 'The sentinel is the only evidence you finished. Write it last with scripts/sentinel.py.', assistant: '' },
      fragments: { film: 'Encode with the house settings.', 'game-code': 'Read a shipped one first.' },
      skills: { 'queue-empty': 'feed-queue' },
    }
    await writeFile(path, JSON.stringify(config))
    const backup = join(box.home, 'backup')
    await cp(box.root, backup, { recursive: true })

    const result = await adopt(box.root, '1.2.3', options(backup))
    const written = JSON.parse(await readFile(join(box.root, 'positronic.config.json'), 'utf8')) as { prompts?: unknown }

    expect(written.prompts).toEqual({
      task: 'The sentinel is the only evidence you finished. Write it last with scripts/sentinel.py.',
      fragments: { film: 'Encode with the house settings.', 'game-code': 'Read a shipped one first.' },
      skills: { 'queue-empty': 'feed-queue' },
    })
    expect(result.unmapped.filter(field => field.startsWith('prompts.'))).toEqual(['prompts.preamble.assistant'])
  })
})

// Set POSITRONIC_LIVE_ADOPT_CONFIG to an instance's assistant.config.json to adopt a copy of it.
// The file is only read: the test copies it into a scratch folder and checks it is unchanged.
const liveConfig = process.env['POSITRONIC_LIVE_ADOPT_CONFIG']

describe.runIf(liveConfig !== undefined)('adopt a live instance config (POSITRONIC_LIVE_ADOPT_CONFIG)', () => {
  it('maps every lane concurrency and lane pool of the live config', async () => {
    const source = liveConfig!
    const before = await readFile(source, 'utf8')
    const legacy = JSON.parse(before) as { lanes: Record<string, { concurrency?: number; pools?: Record<string, number> }> }
    await rm(box.root, { recursive: true, force: true })
    await cp(legacyFixture, box.root, { recursive: true })
    await writeFile(join(box.root, 'assistant.config.json'), before)
    const backup = join(box.home, 'backup')
    await cp(box.root, backup, { recursive: true })

    const result = await adopt(box.root, '1.2.3', options(backup))

    const { lanes } = JSON.parse(await readFile(join(box.root, 'positronic.config.json'), 'utf8')) as { lanes: { name: string }[] }
    for (const [name, lane] of Object.entries(legacy.lanes)) {
      expect(lanes.find(entry => entry.name === name)).toMatchObject({
        ...(lane.concurrency === undefined ? {} : { concurrency: lane.concurrency }),
        ...(lane.pools === undefined ? {} : { poolCaps: lane.pools }),
      })
    }
    expect(result.unmapped.filter(field => /^lanes\.[^.]+\.(?:concurrency|pools)/.test(field))).toEqual([])
    // The done contract an adopted task must read reaches the Positronic config whole.
    // So do the run pane's opening text and the skill for each prompt kind, which its prompts name.
    const prompts = (JSON.parse(before) as { prompts?: { preamble?: { task?: string; assistant?: string }; skills?: Record<string, string> } }).prompts
    const carried = (JSON.parse(await readFile(join(box.root, 'positronic.config.json'), 'utf8')) as {
      prompts?: { task?: string; assistant?: string; skills?: Record<string, string> }
    }).prompts
    if (prompts?.preamble?.task) expect(carried?.task).toBe(prompts.preamble.task)
    if (prompts?.preamble?.assistant) expect(carried?.assistant).toBe(prompts.preamble.assistant)
    if (prompts?.skills) expect(carried?.skills).toEqual(prompts.skills)
    // An empty preamble has nothing to carry, and adopt names it unmapped.
    const empty = Object.entries(prompts?.preamble ?? {}).flatMap(([key, text]) => text.trim() === '' ? [`prompts.preamble.${key}`] : [])
    expect(result.unmapped.filter(field => field.startsWith('prompts.'))).toEqual(empty)
    expect(await readFile(source, 'utf8')).toBe(before)
  })
})

describe('adoption migrates legacy engine state', () => {
  it('copies var state into the new state home', async () => {
    const legacy = join(box.root, 'var')
    const backup = join(box.home, 'backup')
    await rm(legacy, { recursive: true, force: true })
    await mkdir(join(legacy, 'inbox'), { recursive: true })
    await writeFile(join(legacy, 'inbox', 'note.json'), '{"text":"preserve this state"}\n')
    await cp(box.root, backup, { recursive: true })

    const result = await adopt(box.root, '1.2.3', options(backup))

    expect(result.adopted).toBe(true)
    expect(result.findings.map(finding => finding.path)).toContain('var')
    expect(await readFile(join(box.home, 'state', 'positronic', 'sample', 'inbox', 'note.json'), 'utf8'))
      .toBe('{"text":"preserve this state"}\n')
    expect(await readFile(join(legacy, 'inbox', 'note.json'), 'utf8')).toBe('{"text":"preserve this state"}\n')
  })
})
