import { appendFile, chmod, mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, relative } from 'node:path'
import { expect, test } from 'vitest'
import { doctor } from '../src/doctor.js'
import { checkLaneJob } from '../src/lane-job-check.js'
import type { Command } from '../src/command.js'
import { questions, readConfig } from '../src/install-config.js'
import type { InstallConfig } from '../src/install-config.js'
import { binaries, prerequisites } from '../src/prerequisites.js'
import { stableNode } from '../src/stable-node.js'
import { init } from '../src/install.js'
import { jobDirectory, jobFiles, jobPrefix } from '../src/scheduler-files.js'
import { checkRecallJob, writeRecallJob } from '../src/recall-index.js'
import { writeCapabilities } from '../src/capabilities.js'
import { writeConfig } from '../src/install-config.js'
import { startChat } from '../src/chat.js'
import { schedule } from '../src/schedule-command.js'
import { installFixture } from './install-fixture.js'

async function initializedFixture(options?: { stamp?: { commit?: string; branch?: string; dirty?: boolean; tag?: string | null } | null }) {
  const fixture = await installFixture(options)
  await init([], fixture.ask(), fixture.home, fixture.run, fixture.pkg, '24.0.0', {})
  return fixture
}

async function repair(folder: string, command: string) {
  return `'${(await readConfig(folder)).runtime}' ${command} --folder '${folder}'`
}

async function prerequisiteConfig(root: string, chat = 'codex', tasks = '') {
  const answers = ['nova', join(root, 'instance'), chat, tasks, '']
  return questions(async () => answers.shift()!, root)
}

test('doctor reports invalid config and skips every install check', async () => {
  const root = await mkdtemp(join(tmpdir(), 'positronic-doctor-config-'))
  try {
    const calls: string[] = []
    const result = await doctor(join(root, 'missing'), root, (program) => { calls.push(program); return '' }, root, {})
    expect(result).toEqual({
      code: 1,
      stdout: 'red config: Error: Missing positronic.config.json; fix: restore or edit positronic.config.json, or run init from the intended release in an empty folder\n',
      stderr: '',
    })
    expect(calls).toEqual([])
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('doctor names a run with no ending and no live claim holder', async () => {
  const fixture = await initializedFixture()
  try {
    const logDir = join(fixture.home, '.local/state/positronic/nova/runs/run-dead')
    await mkdir(logDir, { recursive: true })
    await writeFile(join(logDir, 'log.jsonl'), `${JSON.stringify({ id: 'claim', at: 1, kind: 'run.claimed', runId: 'run-dead', lane: 'night', title: 'Night' })}\n`)
    // A complete-looking tail without a newline has not been committed.
    await appendFile(join(logDir, 'log.jsonl'), '{"kind":"run.ended","outcome":"crashed"}')
    const endedDir = join(logDir, '../run-ended')
    await mkdir(endedDir)
    await writeFile(join(endedDir, 'log.jsonl'), [
      { id: 'claim', at: 1, kind: 'run.claimed', runId: 'run-ended', lane: 'night', title: 'Night' },
      { id: 'end', at: 2, kind: 'run.ended', outcome: 'crashed', origin: { kind: 'human', via: 'cli' }, causedBy: null },
    ].map(event => JSON.stringify(event).replace('"kind":', '"kind" : ')).join('\n') + '\n')
    const result = await doctor(fixture.folder, fixture.home, fixture.run, fixture.pkg, {})

    expect(result.stdout).not.toContain('run-ended has no run.ended')
    expect(result.stdout).toContain(`warn unended runs: run-dead has no run.ended and no live daemon; fix: run ${await repair(fixture.folder, 'run end <run>')}`)
  } finally { await fixture.close() }
})

test('doctor reads a relative folder like its absolute path and refuses a blank one', async () => {
  const fixture = await initializedFixture()
  try {
    const absolute = await doctor(fixture.folder, fixture.home, fixture.run, fixture.pkg, {})
    expect(await doctor(`${relative(process.cwd(), fixture.folder)}/`, fixture.home, fixture.run, fixture.pkg, {})).toEqual(absolute)
    const blank = await doctor('', fixture.home, fixture.run, fixture.pkg, {})
    expect(blank.code).toBe(1)
    expect(blank.stdout).toMatch(/^red config: Error: Folder is blank; fix: pass --folder <instance folder>/)
  } finally { await fixture.close() }
})

test('doctor names an old config root with no sign-in and explains ordinary panes ignore it', async () => {
  const fixture = await initializedFixture()
  try {
    const config = await readConfig(fixture.folder)
    config.roots.codex = join(fixture.home, '.config/positronic/nova/codex')
    await writeConfig(config)
    const result = await doctor(fixture.folder, fixture.home, fixture.run, fixture.pkg, {})
    expect(result.stdout).toContain(`roots.codex points at ${config.roots.codex}, which has no recorded sign-in; ordinary panes ignore it`)
  } finally { await fixture.close() }
})

test('doctor reports a missing prerequisite with its caller-facing fix', async () => {
  const fixture = await initializedFixture()
  try {
    const run = (program: string, args: string[], cwd?: string) => {
      if (program === 'git' && args[0] === '--version') throw new Error('missing')
      return fixture.run(program, args, cwd)
    }
    const result = await doctor(fixture.folder, fixture.home, run, fixture.pkg, {})
    expect(result.stdout).toContain('red prerequisites: Error: Prerequisite git --version missing; fix: install git; fix: install the named tool or set git user.name and user.email')
    expect(result.code).toBe(1)
  } finally { await fixture.close() }
})

test('doctor reports the asking-skill failure independently', async () => {
  const fixture = await initializedFixture()
  try {
    await rm(join(fixture.home, '.agents/skills/asking-nova/SKILL.md'))
    const result = await doctor(fixture.folder, fixture.home, fixture.run, fixture.pkg, {})
    expect(result.stdout).toContain('red asking skills: Error: missing skill in')
    expect(result.stdout).toContain(`; fix: run '${(await readConfig(fixture.folder)).runtime}' upgrade --folder '${fixture.folder}' --apply; review machine skipSkillFolders`)
    expect(result.stdout).not.toContain('red prerequisites:')
  } finally { await fixture.close() }
})

test('doctor leaves an asking skill the instance wrote for itself green', async () => {
  // An adopted instance keeps its own `asking-<name>` skill, which names
  // no Positronic session, and doctor's fix for it (`upgrade --apply`) used to replace it.
  const fixture = await initializedFixture()
  try {
    const own = '---\nname: asking-nova\ndescription: The desk\'s own route.\n---\n\nRun ask.py report.\n'
    await writeFile(join(fixture.home, '.agents/skills/asking-nova/SKILL.md'), own)
    const result = await doctor(fixture.folder, fixture.home, fixture.run, fixture.pkg, {})
    expect(result.stdout).not.toContain('red asking skills')
    await writeFile(join(fixture.home, '.agents/skills/asking-nova/SKILL.md'), '---\nname: asking-other\n---\n')
    expect((await doctor(fixture.folder, fixture.home, fixture.run, fixture.pkg, {})).stdout).toContain('red asking skills: Error: missing skill in')
  } finally { await fixture.close() }
})

test('doctor reports a release version mismatch with its specific fix', async () => {
  const fixture = await initializedFixture()
  try {
    await writeFile(join(fixture.folder, '.positronic-version'), 'stale')
    const result = await doctor(fixture.folder, fixture.home, fixture.run, fixture.pkg, {})
    expect(result.stdout).toContain(`red release: Error: engine and skeleton version differ; fix: run '${(await readConfig(fixture.folder)).runtime}' upgrade --folder '${fixture.folder}' --apply`)
  } finally { await fixture.close() }
})

test('doctor rejects a blocked chat even when its identity and folder match', async () => {
  const fixture = await initializedFixture()
  try {
    const run = (program: string, args: string[], cwd?: string) => {
      if (program === 'herdr' && args.includes('get')) return JSON.stringify({ result: { agent: { name: 'nova', agent: 'codex', cwd: fixture.folder, interactive_ready: true, agent_status: 'blocked' } } })
      return fixture.run(program, args, cwd)
    }
    const result = await doctor(fixture.folder, fixture.home, run, fixture.pkg, {})
    expect(result.stdout).toContain('red chat: Error: chat has not answered in its session')
  } finally { await fixture.close() }
})

test('doctor accepts a working chat while interactive readiness is false', async () => {
  const fixture = await initializedFixture()
  try {
    const run = (program: string, args: string[], cwd?: string) => {
      if (program === 'herdr' && args.includes('get')) return JSON.stringify({ result: { agent: { name: 'nova', agent: 'codex', cwd: fixture.folder, interactive_ready: false, agent_status: 'working' } } })
      return fixture.run(program, args, cwd)
    }
    const result = await doctor(fixture.folder, fixture.home, run, fixture.pkg, {})
    expect(result.stdout).toContain('green chat')
  } finally { await fixture.close() }
})

test('doctor reports mismatched chat identity, harness, and folder', async () => {
  const fixture = await initializedFixture()
  try {
    const otherFolder = join(fixture.root, 'other instance')
    await mkdir(otherFolder)
    const mismatches = [
      { name: 'other', agent: 'codex', cwd: fixture.folder, error: 'chat has not answered in its session' },
      { name: 'nova', agent: 'pi', cwd: fixture.folder, error: 'chat harness or folder differs from config' },
      { name: 'nova', agent: 'codex', cwd: otherFolder, error: 'chat harness or folder differs from config' },
    ]
    for (const agent of mismatches) {
      const run = (program: string, args: string[], cwd?: string) => {
        if (program === 'herdr' && args.includes('get')) return JSON.stringify({ result: { agent: { ...agent, interactive_ready: true, agent_status: 'idle' } } })
        return fixture.run(program, args, cwd)
      }
      const result = await doctor(fixture.folder, fixture.home, run, fixture.pkg, {})
      expect(result.stdout).toContain(`red chat: Error: ${agent.error}`)
    }
  } finally { await fixture.close() }
})

test('doctor reports an unexpected scheduler job as stale', async () => {
  const fixture = await initializedFixture()
  try {
    const platform = process.platform === 'darwin' ? 'darwin' : 'linux'
    const directory = jobDirectory(fixture.home, platform)
    await mkdir(directory, { recursive: true })
    const config = await readConfig(fixture.folder)
    const orphan = { name: 'orphan', at: '23:00', until: '07:00', on: true }
    for (const [file, body] of Object.entries(jobFiles(config, orphan, process.execPath, config.runtime!, platform, ''))) await writeFile(join(directory, file), body)
    const result = await doctor(fixture.folder, fixture.home, fixture.run, fixture.pkg, {})
    expect(result.stdout).toContain('red lane jobs: Error: stale job')
  } finally { await fixture.close() }
})

test('doctor reports an enabled lane with no installed scheduler job', async () => {
  const fixture = await initializedFixture()
  try {
    const configPath = join(fixture.folder, 'positronic.config.json')
    const config = JSON.parse(await readFile(configPath, 'utf8')) as { lanes: { name: string; at: string; until: string; on: boolean }[] }
    config.lanes = [{ name: 'night', at: '23:00', until: '07:00', on: true }]
    await writeFile(configPath, JSON.stringify(config))
    const result = await doctor(fixture.folder, fixture.home, fixture.run, fixture.pkg, {})
    expect(result.stdout).toContain(`red lane jobs: Error: missing job night; fix: run ${await repair(fixture.folder, 'schedule')}`)
  } finally { await fixture.close() }
})

test('doctor reports a daily installed recall job when config has changed to weekly', async () => {
  const fixture = await initializedFixture()
  try {
    const config = await readConfig(fixture.folder)
    config.recall = { memex: {
      root: join(fixture.root, 'memex'), claude: join(fixture.root, 'claude'), clis: [], exclude: [], embeddings: true,
      schedule: { every: 'week', weekday: 0, hour: 19 },
    } }
    config.scope.recall = join(fixture.root, 'memex')
    await writeConfig(config)
    await writeRecallJob({ ...config, recall: { memex: { ...config.recall.memex, schedule: { every: 'day', hour: 18 } } } }, fixture.home, process.platform === 'darwin' ? 'darwin' : 'linux', process.execPath, '/tmp/positronic')
    const result = await doctor(fixture.folder, fixture.home, fixture.run, fixture.pkg, {})
    expect(result.stdout).toContain(`red recall index job: Error: recall job schedule differs from config; fix: run ${await repair(fixture.folder, 'recall install')}`)
  } finally { await fixture.close() }
})

test('doctor reads the recall index through memex stats: missing, refused, zero vectors, stale, healthy', async () => {
  const fixture = await initializedFixture()
  try {
    const root = join(fixture.root, 'memex')
    const config = await readConfig(fixture.folder)
    config.recall = { memex: {
      root, binary: '/stub/memex', claude: join(fixture.root, 'claude'), clis: [], exclude: [], embeddings: true,
      schedule: { every: 'day', hour: 18 },
    } }
    config.scope.recall = root
    await writeConfig(config)
    await writeRecallJob(config, fixture.home, process.platform === 'darwin' ? 'darwin' : 'linux', process.execPath, '/tmp/positronic')
    const fix = `; fix: run ${await repair(fixture.folder, 'recall index')}; if memex refuses, check recall.memex.binary and recall.memex.root; if the index goes stale again, run ${await repair(fixture.folder, 'recall install')}`
    // The text memex 0.32 prints, trimmed to the lines doctor reads.
    const readout = (vectors: string) => `index: ${join(root, 'index')}\ndocuments: 12\nmemory documents: 0\nvectors: ${vectors}\n\nindexing:\n  last-scan: never (stale)\n`
    let answer: () => string = () => readout('40')
    const asked: string[][] = []
    const run = (program: string, args: string[], cwd?: string) => {
      if (program === '/stub/memex') { asked.push(args); return answer() }
      return fixture.run(program, args, cwd)
    }
    const line = async () => (await doctor(fixture.folder, fixture.home, run, fixture.pkg, {})).stdout.split('\n').find(text => /^\w+ recall index(:|$)/.test(text))

    expect(await line()).toBe(`red recall index: Error: missing recall index ${join(root, 'index')}${fix}`)
    expect(asked).toEqual([])

    await mkdir(join(root, 'index'), { recursive: true })
    answer = () => { throw Object.assign(new Error('exit 2'), { status: 2, stderr: 'error: index is locked\n' }) }
    expect(await line()).toBe(`red recall index: Error: memex stats refused: error: index is locked${fix}`)
    expect(asked.at(-1)).toEqual(['stats', '--no-update-check', '--non-interactive', '--root', root])

    answer = () => readout('none')
    expect(await line()).toBe(`red recall index: Error: 12 document(s) and no vectors while recall.memex.embeddings is on${fix}`)

    answer = () => readout('40')
    const old = new Date(Date.now() - 31 * 3_600_000)
    await utimes(join(root, 'index'), old, old)
    expect(await line()).toBe(`warn recall index: stale: last written 31 hours ago; the daily schedule allows 30${fix}`)

    const fresh = new Date(Date.now() - 2 * 3_600_000)
    await utimes(join(root, 'index'), fresh, fresh)
    expect(await line()).toBe('green recall index')

    // an index with nothing in it yet is a first day, a note and not a red line.
    answer = () => `index: ${join(root, 'index')}\ndocuments: 0\nmemory documents: 0\nvectors: none\n`
    expect(await line()).toBe(`warn recall index: empty: no transcript is indexed yet, so recall finds nothing${fix}`)
  } finally { await fixture.close() }
})

test('doctor rejects a scheduler job that still points into Cellar', async () => {
  const fixture = await initializedFixture()
  try {
    const configPath = join(fixture.folder, 'positronic.config.json')
    const config = JSON.parse(await readFile(configPath, 'utf8')) as InstallConfig
    config.lanes = [{ name: 'night', at: '23:00', until: '07:00', on: true }]
    await writeFile(configPath, JSON.stringify(config))
    const platform = process.platform === 'darwin' ? 'darwin' : 'linux'
    const directory = jobDirectory(fixture.home, platform)
    await mkdir(directory, { recursive: true })
    const suffix = platform === 'darwin' ? 'plist' : 'service'
    await writeFile(join(directory, `${jobPrefix(config)}night.${suffix}`), '/opt/homebrew/Cellar/node/24/bin/node')
    if (platform === 'linux') await writeFile(join(directory, `${jobPrefix(config)}night.timer`), '')
    const result = await doctor(fixture.folder, fixture.home, fixture.run, fixture.pkg, {})
    expect(result.stdout).toContain(`red lane jobs: Error: unstable Node path in ${jobPrefix(config)}night.${suffix}`)
  } finally { await fixture.close() }
})

test('doctor never calls a disabled lane job loaded, even while the scheduler still holds it', async () => {
  const fixture = await initializedFixture()
  try {
    const configPath = join(fixture.folder, 'positronic.config.json')
    const config = JSON.parse(await readFile(configPath, 'utf8')) as InstallConfig
    config.lanes = [{ name: 'night', at: '23:00', until: '07:00', on: true }]
    await writeFile(configPath, JSON.stringify(config))
    await writeCapabilities(await readConfig(fixture.folder), fixture.home, {})
    const platform = process.platform === 'darwin' ? 'darwin' : 'linux'
    const directory = jobDirectory(fixture.home, platform)
    await mkdir(directory, { recursive: true })
    const tools = join(fixture.root, 'tools')
    await herdrIn(tools)
    for (const [file, body] of Object.entries(jobFiles(config, config.lanes[0]!, '/stable/node', config.runtime!, platform, tools))) await writeFile(join(directory, file), body)
    const label = `${jobPrefix(config)}night`
    const asked: string[] = []
    // Loaded and disabled at once: launchctl print and systemctl is-active both still answer yes.
    const baseRun = nodeAnswers(fixture, '/stable/node', 'v24.11.0\n')
    const run = (program: string, args: string[], cwd?: string) => {
      if (program === 'launchctl' && args[0] === 'print-disabled') { asked.push('print-disabled'); return `disabled services = {\n\t"${label}" => disabled\n}\n` }
      if (program === 'systemctl' && args.includes('is-enabled')) { asked.push('is-enabled'); throw Object.assign(new Error('exit 1'), { status: 1, stdout: 'disabled\n', stderr: '' }) }
      return baseRun(program, args, cwd)
    }
    const result = await doctor(fixture.folder, fixture.home, run, fixture.pkg, {})
    expect(asked).toEqual([platform === 'darwin' ? 'print-disabled' : 'is-enabled'])
    expect(result.stdout).toContain('green lane jobs')
    expect(result.stdout).toContain(`warn lane job night: disabled; fix: ${platform === 'darwin' ? `launchctl enable gui/${process.getuid?.() ?? 0}/${label}` : `${await repair(fixture.folder, 'schedule')} once the run pane answers`}`)
    expect(result.stdout).not.toMatch(/green lane job night|lane job night: loaded/)
    expect(result.code, result.stdout).toBe(0)
    const loaded = await doctor(fixture.folder, fixture.home, baseRun, fixture.pkg, {})
    expect(loaded.stdout).toContain('green lane job night\n')
  } finally { await fixture.close() }
})

const platform = process.platform === 'darwin' ? 'darwin' : 'linux'

/** An initialized instance with lane night on and its real job files installed, naming `node` and the PATH `pathFor` builds. */
async function laneJobFixture(node: string, pathFor: (root: string) => string) {
  const fixture = await initializedFixture()
  const config = await readConfig(fixture.folder)
  config.lanes = [{ name: 'night', at: '23:00', until: '07:00', on: true }]
  await writeConfig(config)
  const directory = jobDirectory(fixture.home, platform)
  await mkdir(directory, { recursive: true })
  const install = async (path: string) => {
    for (const [name, text] of Object.entries(jobFiles(config, config.lanes[0]!, node, config.runtime!, platform, path))) await writeFile(join(directory, name), text)
  }
  await install(pathFor(fixture.root))
  return { fixture, install, job: `${jobPrefix(config)}night.${platform === 'darwin' ? 'plist' : 'service'}` }
}

async function herdrIn(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'herdr'), '#!/bin/sh\nexit 0\n')
  await chmod(join(directory, 'herdr'), 0o755)
}

/** The fixture runner, except that the job's Node answers `--version` with `version`. */
const nodeAnswers = (fixture: { run: Command }, node: string, version: string | Error): Command => (program, args, cwd) => {
  if (program !== node) return fixture.run(program, args, cwd)
  if (version instanceof Error) throw version
  return args[0] === '--version' ? version : ''
}

test('doctor holds the Node each lane job runs to the supported range, not only its own', async () => {
  const node = '/opt/old/bin/node'
  const { fixture, job } = await laneJobFixture(node, root => join(root, 'tools'))
  try {
    await herdrIn(join(fixture.root, 'tools'))
    const old = await doctor(fixture.folder, fixture.home, nodeAnswers(fixture, node, 'v20.19.0\n'), fixture.pkg, {})
    expect(old.stdout).toContain('green prerequisites')
    expect(old.stdout).toContain(`red lane jobs: Error: Node ${node} in ${job} is v20.19.0, outside >=24 <27; fix: run ${await repair(fixture.folder, 'schedule')}`)
    expect(old.code).toBe(1)

    for (const answer of ['  ', new Error('ENOENT')]) {
      const silent = await doctor(fixture.folder, fixture.home, nodeAnswers(fixture, node, answer), fixture.pkg, {})
      expect(silent.stdout).toContain(`red lane jobs: Error: Node ${node} in ${job} is missing or gives no version`)
    }

    const current = await doctor(fixture.folder, fixture.home, nodeAnswers(fixture, node, 'v24.11.0\n'), fixture.pkg, {})
    expect(current.stdout).toContain('green lane jobs')
  } finally { await fixture.close() }
})

test.skipIf(process.platform !== 'linux')('doctor does not compare releases for a same-name legacy lane unit', async () => {
  const { fixture, job } = await laneJobFixture(process.execPath, root => join(root, 'tools'))
  try {
    await herdrIn(join(fixture.root, 'tools'))
    const path = join(jobDirectory(fixture.home, platform), job)
    const config = await readConfig(fixture.folder)
    const original = await readFile(path, 'utf8')
    const legacy = original.replace('Description=Positronic ', 'Description=Legacy ').replace(config.runtime!, '/old/releases/positronic.mjs')
    await writeFile(path, legacy)
    const result = await doctor(fixture.folder, fixture.home, nodeAnswers(fixture, process.execPath, 'v24.0.0\n'), fixture.pkg, {})
    expect(result.stdout).not.toContain('red lane jobs:')
    expect(result.stdout).not.toContain('/old/releases/positronic.mjs')
  } finally { await fixture.close() }
})

test('doctor goes red when herdr is not on a lane job\'s own PATH', async () => {
  const node = '/opt/good/bin/node'
  const { fixture, install, job } = await laneJobFixture(node, root => `${join(root, 'empty')}:/nonexistent/positronic-tools`)
  try {
    await mkdir(join(fixture.root, 'empty'))
    const run = nodeAnswers(fixture, node, 'v24.11.0\n')
    expect((await doctor(fixture.folder, fixture.home, run, fixture.pkg, {})).stdout).toContain(`red lane jobs: Error: herdr is not on the PATH of ${job}`)

    await herdrIn(join(fixture.root, 'tools'))
    await install(`${join(fixture.root, 'empty')}:${join(fixture.root, 'tools')}`)
    expect((await doctor(fixture.folder, fixture.home, run, fixture.pkg, {})).stdout).toContain('green lane jobs')
  } finally { await fixture.close() }
})

test('a launchd lane job is read for its Node and its PATH', async () => {
  const root = await mkdtemp(join(tmpdir(), 'positronic-lane-job-check-'))
  try {
    const config = await prerequisiteConfig(root)
    const lane = { name: 'night', at: '23:00', until: '07:00', on: true }
    const tools = join(root, 'tools & more')
    const [[file, plist]] = Object.entries(jobFiles(config, lane, '/opt/job/bin/node', '/tmp/positronic.mjs', 'darwin', tools)) as [[string, string]]
    const answering = (version: string): Command => program => program === '/opt/job/bin/node' ? version : 'present'
    await expect(checkLaneJob(file, plist, answering('v20.19.0'))).rejects.toThrow(`Node /opt/job/bin/node in ${file} is v20.19.0, outside >=24 <27`)
    await expect(checkLaneJob(file, plist, answering('v24.0.0'))).rejects.toThrow(`herdr is not on the PATH of ${file}`)
    await herdrIn(tools)
    await expect(checkLaneJob(file, plist, answering('v24.0.0'))).resolves.toBeUndefined()
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('doctor does not call an installed recall index job a stale lane job', async () => {
  const fixture = await initializedFixture()
  try {
    const config = await readConfig(fixture.folder)
    config.recall = { memex: { root: join(fixture.root, 'memex'), claude: join(fixture.root, 'claude'), clis: [], exclude: [], embeddings: true, schedule: { every: 'day', hour: 18 } } }
    config.scope.recall = join(fixture.root, 'memex')
    await writeConfig(config)
    await writeRecallJob(config, fixture.home, platform, process.execPath, '/tmp/positronic')
    const result = await doctor(fixture.folder, fixture.home, fixture.run, fixture.pkg, {})
    expect(result.stdout).toContain('green lane jobs')
    expect(result.stdout).toContain('green recall index job')
  } finally { await fixture.close() }
})

test('doctor names the model cache an installed recall job loads from when config names another', async () => {
  const fixture = await initializedFixture()
  try {
    const config = await readConfig(fixture.folder)
    const memex = { root: join(fixture.root, 'memex'), claude: join(fixture.root, 'claude'), clis: [], exclude: [], embeddings: true, schedule: { every: 'day' as const, hour: 18 } }
    config.recall = { memex }
    config.scope.recall = join(fixture.root, 'memex')
    await writeConfig(config)
    const old = join(fixture.root, 'old cache')
    await writeRecallJob({ ...config, recall: { memex: { ...memex, modelCache: old } } }, fixture.home, platform, process.execPath, '/tmp/positronic')
    const result = await doctor(fixture.folder, fixture.home, fixture.run, fixture.pkg, {})
    expect(result.stdout).toContain(`red recall index job: Error: recall job loads its model cache from ${old}, not ${join(fixture.root, 'memex', '.fastembed_cache')}; fix: run ${await repair(fixture.folder, 'recall install')}`)

    for (const scheduler of ['darwin', 'linux'] as const) {
      await writeRecallJob({ ...config, recall: { memex: { ...memex, modelCache: old } } }, fixture.home, scheduler, process.execPath, '/tmp/positronic')
      await expect(checkRecallJob(config, fixture.home, scheduler)).rejects.toThrow(`recall job loads its model cache from ${old}, not ${join(fixture.root, 'memex', '.fastembed_cache')}`)
      await writeRecallJob(config, fixture.home, scheduler, process.execPath, '/tmp/positronic')
      await expect(checkRecallJob(config, fixture.home, scheduler)).resolves.toBeUndefined()
    }
  } finally { await fixture.close() }
})

test('prerequisites accept Node 26 and reject Node 27', async () => {
  const root = await mkdtemp(join(tmpdir(), 'positronic-node-range-'))
  try {
    const config = await prerequisiteConfig(root)
    await mkdir(config.folder)
    await mkdir(join(root, 'skeleton'))
    const run = () => 'present'
    await expect(prerequisites(config, run, '26.9.0', root)).resolves.toBeUndefined()
    await expect(prerequisites(config, run, '27.0.0', root)).rejects.toThrow('Prerequisite Node >=24 <27 missing; fix: install Node 24, 25 or 26')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('prerequisites treat an empty version response as a missing command', async () => {
  const root = await mkdtemp(join(tmpdir(), 'positronic-empty-prereq-'))
  try {
    const config = await prerequisiteConfig(root)
    await mkdir(config.folder)
    await mkdir(join(root, 'skeleton'))
    const run = (program: string) => program === 'git' ? '  ' : 'present'
    await expect(prerequisites(config, run, '24.0.0', root)).rejects.toThrow('Prerequisite git --version missing; fix: install git')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('prerequisites invoke the configured harness once when chat and tasks share it', async () => {
  const root = await mkdtemp(join(tmpdir(), 'positronic-harness-prereq-'))
  try {
    const config = await prerequisiteConfig(root, 'opencode')
    await mkdir(config.folder)
    await mkdir(join(root, 'skeleton'))
    const calls: { program: string; args: string[] }[] = []
    await prerequisites(config, (program, args) => { calls.push({ program, args }); return 'present' }, '24.0.0', root)
    expect(calls.filter(call => call.program === binaries.opencode)).toHaveLength(1)
    expect(calls).toContainEqual({ program: 'opencode', args: ['--version'] })
    expect(calls).toContainEqual({ program: 'herdr', args: ['--version'] })
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('prerequisites propagate a missing release skeleton', async () => {
  const root = await mkdtemp(join(tmpdir(), 'positronic-missing-skeleton-'))
  try {
    const config = await prerequisiteConfig(root)
    await mkdir(config.folder)
    await expect(prerequisites(config, () => 'present', '24.0.0', join(root, 'missing'))).rejects.toMatchObject({ code: 'ENOENT' })
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('stableNode returns an executable already at a stable path', async () => {
  const root = await mkdtemp(join(tmpdir(), 'positronic-stable-node-'))
  try {
    const executable = join(root, 'node')
    await writeFile(executable, '')
    expect(await stableNode(executable, { PATH: '' })).toBe(executable)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('stableNode skips relative and mismatched candidates before the matching stable symlink', async () => {
  const root = await mkdtemp(join(tmpdir(), 'positronic-node-candidates-'))
  try {
    const target = join(root, 'Cellar', 'node')
    const other = join(root, 'other-node')
    const first = join(root, 'first')
    const second = join(root, 'second')
    await Promise.all([mkdir(first), mkdir(second), mkdir(join(root, 'Cellar'))])
    await Promise.all([writeFile(target, ''), writeFile(other, '')])
    await symlink(other, join(first, 'node'))
    await symlink(target, join(second, 'node'))
    const paths = [relative(process.cwd(), second), first, second].join(delimiter)
    expect(await stableNode(target, { PATH: paths })).toBe(join(second, 'node'))
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('stableNode skips unresolvable candidates and refuses Cellar-only candidates', async () => {
  const root = await mkdtemp(join(tmpdir(), 'positronic-node-cellar-'))
  try {
    const target = join(root, 'Cellar', 'node')
    const stable = join(root, 'stable')
    await mkdir(join(root, 'Cellar'), { recursive: true })
    await mkdir(stable)
    await writeFile(target, '')
    await symlink(join(root, 'missing-node'), join(stable, 'node'))
    await expect(stableNode(target, { PATH: stable })).rejects.toThrow('No stable Node path; fix: add a non-Cellar node symlink to PATH')
    const good = join(root, 'good')
    await mkdir(good)
    await symlink(target, join(good, 'node'))
    expect(await stableNode(target, { PATH: [stable, good].join(delimiter) })).toBe(join(good, 'node'))
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('stableNode rejects when the executable itself cannot be resolved', async () => {
  const root = await mkdtemp(join(tmpdir(), 'positronic-missing-node-'))
  try {
    await expect(stableNode(join(root, 'missing-node'), { PATH: '' })).rejects.toMatchObject({ code: 'ENOENT' })
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('doctor reports green stamp for clean tagged runtime', async () => {
  const fixture = await initializedFixture()
  try {
    const result = await doctor(fixture.folder, fixture.home, fixture.run, fixture.pkg, {})
    expect(result.stdout).toContain('green stamp')
  } finally { await fixture.close() }
})

test('doctor refuses runtime with missing stamp', async () => {
  const fixture = await initializedFixture({ stamp: null })
  try {
    const result = await doctor(fixture.folder, fixture.home, fixture.run, fixture.pkg, {})
    expect(result.stdout).toContain(`red stamp: Error: missing stamp; fix: use a clean tagged release to upgrade this folder, or for a clean untagged build run POSITRONIC_ALLOW_DEV_BUILD=1 ${await repair(fixture.folder, 'doctor')}`)
    expect(result.code).toBe(1)
  } finally { await fixture.close() }
})

test('doctor refuses runtime with dirty stamp', async () => {
  const fixture = await initializedFixture({ stamp: { commit: '0123456789abcdef0123456789abcdef01234567', branch: 'main', dirty: true, tag: 'v0.1.0' } })
  try {
    const result = await doctor(fixture.folder, fixture.home, fixture.run, fixture.pkg, {})
    expect(result.stdout).toContain(`red stamp: Error: dirty runtime build; fix: use a clean tagged release to upgrade this folder, or for a clean untagged build run POSITRONIC_ALLOW_DEV_BUILD=1 ${await repair(fixture.folder, 'doctor')}`)
    expect(result.code).toBe(1)
  } finally { await fixture.close() }
})

test('doctor refuses untagged development runtime without explicit allowance and accepts it with allowance', async () => {
  const fixture = await initializedFixture({ stamp: { commit: '0123456789abcdef0123456789abcdef01234567', branch: 'feat/test', dirty: false, tag: null } })
  try {
    const result = await doctor(fixture.folder, fixture.home, fixture.run, fixture.pkg, {})
    expect(result.stdout).toContain(`red stamp: Error: untagged development build; set POSITRONIC_ALLOW_DEV_BUILD=1 to allow; fix: use a clean tagged release to upgrade this folder, or for a clean untagged build run POSITRONIC_ALLOW_DEV_BUILD=1 ${await repair(fixture.folder, 'doctor')}`)
    expect(result.code).toBe(1)

    const allowed = await doctor(fixture.folder, fixture.home, fixture.run, fixture.pkg, { POSITRONIC_ALLOW_DEV_BUILD: '1' })
    expect(allowed.stdout).toContain('green stamp')
  } finally { await fixture.close() }
})


test.each([
  { tag: 'v0.1.0' },
  { commit: 'not-a-commit', branch: 'main', dirty: false, tag: 'v0.1.0' },
  { commit: '0123456789abcdef0123456789abcdef01234567', branch: '', dirty: false, tag: 'v0.1.0' },
  { commit: '0123456789abcdef0123456789abcdef01234567', branch: 'main', dirty: false },
])('doctor refuses incomplete or invalid provenance even with a development allowance: %j', async stamp => {
  const fixture = await initializedFixture({ stamp })
  try {
    const result = await doctor(fixture.folder, fixture.home, fixture.run, fixture.pkg, { POSITRONIC_ALLOW_DEV_BUILD: '1' })
    expect(result.stdout).toContain('red stamp: Error: invalid stamp')
    expect(result.code).toBe(1)
  } finally { await fixture.close() }
})

test('doctor notes, without failing, when no positronic is on PATH and names the export that fixes it', async () => {
  const fixture = await initializedFixture()
  try {
    const config = await readConfig(fixture.folder)
    const bin = dirname(config.runtime!)
    const empty = join(fixture.home, 'empty-bin')
    const notExecutable = join(fixture.home, 'plain-bin')
    await mkdir(empty)
    await mkdir(notExecutable)
    await writeFile(join(notExecutable, 'positronic'), '#!/bin/sh\n', { mode: 0o644 })

    for (const PATH of [undefined, '', empty, [empty, notExecutable].join(delimiter)]) {
      const result = await doctor(fixture.folder, fixture.home, fixture.run, fixture.pkg, PATH === undefined ? {} : { PATH })
      expect(result.stdout, String(PATH)).toContain(`warn positronic on PATH: positronic is not on PATH, so the chat pane, run pane and first wake cannot run it; fix: export PATH="${bin}:$PATH"`)
      expect(result.code, String(PATH)).toBe(0)
    }

    const found = await doctor(fixture.folder, fixture.home, fixture.run, fixture.pkg, { PATH: [empty, bin].join(delimiter) })
    expect(found.stdout).toContain('green positronic on PATH')
    expect(found.code).toBe(0)
  } finally { await fixture.close() }
})

const lineFor = (stdout: string, name: string): string | undefined => stdout.split('\n').find(line => new RegExp(`^\\w+ ${name}(:|$)`).test(line))

const agySettings = '~/.gemini/antigravity-cli/settings.json'
test.each([
  { content: null, problem: 'is missing', fix: `create ${agySettings} holding {"agentMode": "auto"}` },
  { content: '{', problem: 'is not valid JSON', fix: `repair the JSON in ${agySettings}, with "agentMode": "auto" in its top object` },
  { content: '[]', problem: 'must set agentMode to auto', fix: `set "agentMode": "auto" in ${agySettings}` },
  { content: '{"agentMode":"ask"}', problem: 'must set agentMode to auto', fix: `set "agentMode": "auto" in ${agySettings}` },
])('doctor says how to turn on agy automatic mode when settings hold $content', async ({ content, problem, fix }) => {
  const fixture = await initializedFixture()
  try {
    const config = await readConfig(fixture.folder)
    config.tasks.harnesses = ['agy']
    await writeConfig(config)
    const settings = join(fixture.home, '.gemini/antigravity-cli/settings.json')
    await mkdir(dirname(settings), { recursive: true })
    if (content !== null) await writeFile(settings, content)
    const line = async () => lineFor((await doctor(fixture.folder, fixture.home, fixture.run, fixture.pkg, {})).stdout, 'agy automatic mode')
    expect(await line()).toBe(`red agy automatic mode: Error: ${agySettings} ${problem}; fix: ${fix}, then run ${await repair(fixture.folder, 'doctor')} again`)
    await writeFile(settings, '{"agentMode": "auto"}')
    expect(await line()).toBe('green agy automatic mode')
  } finally { await fixture.close() }
})

/** A runner whose scheduled Node answers with a supported version. */
const supportedNode = (fixture: { run: Command }): Command => (program, args, cwd) =>
  program.endsWith('node') && args[0] === '--version' ? 'v24.11.0\n' : fixture.run(program, args, cwd)

test('doctor names every stale Positronic job, and positronic schedule removes them', async () => {
  const fixture = await initializedFixture()
  try {
    const config = await readConfig(fixture.folder)
    const night = { name: 'night', at: '23:00', until: '07:00', on: true }
    const off = { name: 'day', at: '07:00', until: '19:00', on: false }
    config.lanes = [night, off]
    await writeConfig(config)
    await writeCapabilities(config, fixture.home, {})
    await herdrIn(join(fixture.home, '.local/bin'))
    const directory = jobDirectory(fixture.home, platform)
    await mkdir(directory, { recursive: true })
    const stale: string[] = []
    for (const lane of [off, { ...night, name: 'renamed' }]) {
      for (const [file, body] of Object.entries(jobFiles(config, lane, process.execPath, config.runtime!, platform, ''))) {
        await writeFile(join(directory, file), body)
        stale.push(file)
      }
    }
    const run = supportedNode(fixture)
    const red = lineFor((await doctor(fixture.folder, fixture.home, run, fixture.pkg, {})).stdout, 'lane jobs')
    expect(red).toMatch(/^red lane jobs: Error: stale job /)
    for (const file of stale) expect(red).toContain(file)
    expect(red).toContain(`; fix: run ${await repair(fixture.folder, 'schedule')}; it removes the job files of lanes that are off, renamed or removed`)

    await schedule(config, fixture.home, run, fixture.pkg)
    expect(lineFor((await doctor(fixture.folder, fixture.home, run, fixture.pkg, {})).stdout, 'lane jobs')).toBe('green lane jobs')
  } finally { await fixture.close() }
})

test('doctor only warns about a unit under its prefix that Positronic did not write', async () => {
  const fixture = await initializedFixture()
  try {
    const config = await readConfig(fixture.folder)
    const directory = jobDirectory(fixture.home, platform)
    const file = `${jobPrefix(config)}refresh.${platform === 'darwin' ? 'plist' : 'service'}`
    await mkdir(join(directory, `${file}.d`), { recursive: true })
    await writeFile(join(directory, file), '[Unit]\nDescription=My own refresh\n')
    const result = await doctor(fixture.folder, fixture.home, fixture.run, fixture.pkg, {})
    expect(lineFor(result.stdout, 'lane jobs')).toBe(`warn lane jobs: ${file} is not an enabled lane's job and Positronic did not write it, so schedule leaves it alone; fix: nothing to do if you added it; otherwise stop it and delete its file`)
    expect(result.code, result.stdout).toBe(0)
  } finally { await fixture.close() }
})

/** The fixture runner, except that asking for the chat pane answers `agent`, or fails when there is none. */
const chatPane = (fixture: { run: Command }, agent: () => Record<string, unknown> | undefined): Command => (program, args, cwd) => {
  if (program !== 'herdr' || !args.includes('get') || args.at(-1) !== 'nova') return fixture.run(program, args, cwd)
  const answer = agent()
  if (answer === undefined) throw Object.assign(new Error('agent not found'), { status: 1 })
  return JSON.stringify({ result: { agent: answer } })
}

test.each([
  { state: 'blocked', agent: { interactive_ready: true, agent_status: 'blocked' }, why: 'the pane is blocked', fix: (again: string) => `run herdr session attach nova, answer the prompt in the nova pane, then run ${again} again` },
  { state: 'starting', agent: { interactive_ready: false, agent_status: 'idle' }, why: 'the pane is still starting (agent status idle)', fix: (again: string) => `wait a minute, then run ${again} again; if it stays, run herdr session attach nova and finish the prompt in the nova pane` },
])('doctor tells a $state chat pane apart and says what to do', async ({ agent, why, fix }) => {
  const fixture = await initializedFixture()
  try {
    const run = chatPane(fixture, () => ({ name: 'nova', agent: 'codex', cwd: fixture.folder, ...agent }))
    const result = await doctor(fixture.folder, fixture.home, run, fixture.pkg, {})
    expect(lineFor(result.stdout, 'chat')).toBe(`red chat: Error: chat has not answered in its session: ${why}; fix: ${fix(await repair(fixture.folder, 'doctor'))}`)
  } finally { await fixture.close() }
})

test('doctor tells a stopped chat pane apart, and positronic start clears it', async () => {
  const fixture = await initializedFixture()
  try {
    let running = false
    const stub = chatPane(fixture, () => running ? { name: 'nova', agent: 'codex', cwd: fixture.folder, interactive_ready: true, agent_status: 'idle' } : undefined)
    const run: Command = (program, args, cwd) => {
      if (program === 'herdr' && args.includes('start')) running = true
      return stub(program, args, cwd)
    }
    const line = async () => lineFor((await doctor(fixture.folder, fixture.home, run, fixture.pkg, {})).stdout, 'chat')
    expect(await line()).toBe(`red chat: Error: chat has not answered in its session: no chat pane is running; fix: run ${await repair(fixture.folder, 'start')}`)
    await startChat(await readConfig(fixture.folder), run, async () => {}, async () => [], fixture.home)
    expect(await line()).toBe('green chat')
  } finally { await fixture.close() }
})

test('doctor gives a mismatched chat pane a fix that positronic start will accept', async () => {
  const fixture = await initializedFixture()
  try {
    const run = chatPane(fixture, () => ({ name: 'nova', agent: 'pi', cwd: fixture.folder, interactive_ready: true, agent_status: 'idle', pane_id: 'w3:p6' }))
    const result = await doctor(fixture.folder, fixture.home, run, fixture.pkg, {})
    expect(lineFor(result.stdout, 'chat')).toBe(`red chat: Error: chat harness or folder differs from config; fix: run herdr --session nova pane close w3:p6, then ${await repair(fixture.folder, 'start')}`)
  } finally { await fixture.close() }
})

test('doctor says so when the agy settings cannot be read', async () => {
  const fixture = await initializedFixture()
  try {
    const config = await readConfig(fixture.folder)
    config.tasks.harnesses = ['agy']
    await writeConfig(config)
    await mkdir(join(fixture.home, '.gemini/antigravity-cli/settings.json'), { recursive: true })
    const result = await doctor(fixture.folder, fixture.home, fixture.run, fixture.pkg, {})
    expect(lineFor(result.stdout, 'agy automatic mode')).toBe(`red agy automatic mode: Error: ${agySettings} cannot be read; fix: make ${agySettings} a readable file inside your home folder, with "agentMode": "auto", then run ${await repair(fixture.folder, 'doctor')} again`)
  } finally { await fixture.close() }
})

test('doctor leaves a unit linked in from elsewhere to the person who linked it', async () => {
  const fixture = await initializedFixture()
  try {
    const config = await readConfig(fixture.folder)
    const directory = jobDirectory(fixture.home, platform)
    const file = `${jobPrefix(config)}sweep.${platform === 'darwin' ? 'plist' : 'service'}`
    await mkdir(directory, { recursive: true })
    await writeFile(join(fixture.root, file), '[Unit]\nDescription=My own sweep\n')
    await symlink(join(fixture.root, file), join(directory, file))
    const result = await doctor(fixture.folder, fixture.home, fixture.run, fixture.pkg, {})
    expect(lineFor(result.stdout, 'lane jobs')).toContain(`warn lane jobs: ${file} is not an enabled lane's job`)
    expect(result.code, result.stdout).toBe(0)
  } finally { await fixture.close() }
})

test('doctor sends an enabled lane whose job Positronic did not write to lane on', async () => {
  const { fixture, job } = await laneJobFixture(process.execPath, root => join(root, 'tools'))
  try {
    await writeFile(join(jobDirectory(fixture.home, platform), job), platform === 'darwin'
      ? '<key>ProgramArguments</key><array><string>/bin/bash</string></array>'
      : '[Unit]\nDescription=Legacy night\n[Service]\nExecStart=/bin/bash\n')
    const result = await doctor(fixture.folder, fixture.home, nodeAnswers(fixture, '/bin/bash', 'GNU bash'), fixture.pkg, {})
    expect(lineFor(result.stdout, 'lane jobs')).toContain(`; fix: run ${await repair(fixture.folder, "lane on 'night'")} to hand this job over to Positronic, and follow what it asks`)
  } finally { await fixture.close() }
})
