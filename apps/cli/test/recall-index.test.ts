import { expect, test } from 'vitest'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { indexMinuteFor, recallJobFiles, recallPlan, configTomlFor, syncScope, writeMemexConfig, runRecallIndex } from '../src/recall-index.js'
import { jobVariable } from '../src/schedule-parse.js'
import { questions, writeConfig } from '../src/install-config.js'

const block = (root: string) => ({
  root, claude: join(root, 'claude'), clis: ['codex' as const], projects: ['project'],
  since: '2026-01-01', exclude: ['**/.claude-private/**'], embeddings: true,
  schedule: { every: 'day' as const, hour: 18 },
})

test('default daily and weekly schedules produce low priority calendar jobs without load or interval triggers', () => {
  const daily = recallJobFiles({ name: 'nova', folder: '/tmp/nova', recall: { memex: block('/tmp/memex') } }, '/tmp/home', 'darwin', '/usr/bin/node', '/tmp/positronic')
  const plist = Object.values(daily)[0]!
  expect(plist).toContain('<key>Hour</key><integer>18</integer>')
  expect(plist).toContain(`<key>Minute</key><integer>${indexMinuteFor('dev.positronic.nova.recall-index')}</integer>`)
  expect(plist).toContain('<key>Nice</key><integer>10</integer>')
  expect(plist).toContain('<key>LowPriorityIO</key><true/>')
  expect(plist).not.toMatch(/RunAtLoad|StartInterval|KeepAlive/)

  const weekly = recallJobFiles({ name: 'nova', folder: '/tmp/nova', recall: { memex: { ...block('/tmp/memex'), schedule: { every: 'week' as const, weekday: 0, hour: 19 } } } }, '/tmp/home', 'darwin', '/usr/bin/node', '/tmp/positronic')
  expect(Object.values(weekly)[0]).toContain('<key>Weekday</key><integer>0</integer>')
  const linux = recallJobFiles({ name: 'nova', folder: '/tmp/nova', recall: { memex: block('/tmp/memex') } }, '/tmp/home', 'linux', '/usr/bin/node', '/tmp/positronic')
  expect(Object.values(linux).join('\n')).toContain('Nice=10')
  expect(Object.values(linux).join('\n')).toContain('IOSchedulingClass=idle')
  expect(Object.values(linux).join('\n')).not.toMatch(/OnBootSec/)
})

test('config.toml preserves configured exclusion globs and refuses a hand-written file', async () => {
  const root = await mkdtemp(join(tmpdir(), 'positronic-recall-index-'))
  try {
    const config = configTomlFor(block(root))
    expect(config).toContain('exclude_paths = ["**/.claude-private/**"]')
    await writeMemexConfig(root, config)
    expect(await readFile(join(root, 'config.toml'), 'utf8')).toBe(config)

    const handWritten = join(root, 'hand-written')
    await mkdir(handWritten)
    await writeFile(join(handWritten, 'config.toml'), 'embeddings = false\n')
    await expect(writeMemexConfig(handWritten, config)).rejects.toThrow(/refusing to overwrite/i)
    expect(await readFile(join(handWritten, 'config.toml'), 'utf8')).toBe('embeddings = false\n')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('the recall install entry point activates a daily job under a fixture home', async () => {
  const home = await mkdtemp(join(tmpdir(), 'positronic-recall-cli-'))
  try {
    const bin = join(home, 'bin')
    const calls = join(home, 'scheduler-calls')
    await mkdir(bin)
    const schedulerTools = process.platform === 'darwin' ? ['launchctl'] : ['systemctl', 'loginctl']
    for (const tool of schedulerTools) {
      const executable = join(bin, tool)
      await writeFile(executable, '#!/bin/sh\nprintf "%s %s\\n" "$0" "$*" >> "$SCHEDULER_CALLS"\n')
      await chmod(executable, 0o700)
    }
    const answers = ['nova', join(home, 'instance'), 'codex', '', '']
    const config = await questions(async () => answers.shift()!, home)
    await mkdir(config.folder, { recursive: true })
    config.recall = { memex: { root: join(home, 'memex'), claude: join(home, 'claude'), clis: [], exclude: ['**/.private/**'], embeddings: true, schedule: { every: 'day', hour: 18 } } }
    config.scope.recall = join(home, 'memex')
    await writeConfig(config)
    const configPath = join(config.folder, 'positronic.config.json')
    const raw = JSON.parse(await readFile(configPath, 'utf8')) as { recall: { memex: Record<string, unknown> } }
    delete raw.recall.memex.schedule
    await writeFile(configPath, JSON.stringify(raw))
    const env = { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH ?? ''}`, SCHEDULER_CALLS: calls }
    const output = execFileSync(process.execPath, ['--import', 'tsx', 'apps/cli/src/bin.ts', 'recall', 'install', '--folder', config.folder], { cwd: process.cwd(), env, encoding: 'utf8', timeout: 30000 })
    expect(output).toContain('Recall index job installed:')
    const expected = configTomlFor(config.recall.memex)
    expect(await readFile(join(home, 'memex', 'config.toml'), 'utf8')).toBe(expected)
    const jobs = process.platform === 'darwin' ? join(home, 'Library', 'LaunchAgents') : join(home, '.config', 'systemd', 'user')
    const files = await readdir(jobs)
    expect(files.some(file => file.endsWith(process.platform === 'darwin' ? '.plist' : '.timer'))).toBe(true)
    const schedulerCalls = await readFile(calls, 'utf8')
    if (process.platform === 'darwin') expect(schedulerCalls).toContain('launchctl bootstrap')
    else {
      expect(schedulerCalls).toContain('systemctl --user daemon-reload')
      expect(schedulerCalls).toContain('loginctl enable-linger')
      expect(schedulerCalls).toMatch(/systemctl --user enable --now .*\.timer/)
    }
    if (process.platform === 'darwin') {
      const plist = await readFile(join(jobs, files.find(file => file.endsWith('.plist'))!), 'utf8')
      expect(plist).toContain('<key>Hour</key><integer>18</integer>')
      expect(plist).toMatch(/<key>Minute<\/key><integer>\d+<\/integer>/)
      expect(plist).toContain('<key>Nice</key><integer>10</integer>')
      expect(plist).toContain('<key>LowPriorityIO</key><true/>')
      expect(plist).not.toMatch(/RunAtLoad|StartInterval|KeepAlive/)
    }
  } finally { await rm(home, { recursive: true, force: true }) }
})

test('the index run scopes hardlinks and passes only configured sources to the configured memex binary', async () => {
  const home = await mkdtemp(join(tmpdir(), 'positronic-recall-index-run-'))
  try {
    const answers = ['nova', join(home, 'instance'), 'codex', '', '']
    const config = await questions(async () => answers.shift()!, home)
    await mkdir(config.folder, { recursive: true })
    const root = join(home, 'memex')
    const claude = join(home, 'claude')
    const binary = join(home, 'memex-0.32.0')
    await mkdir(join(claude, 'wanted'), { recursive: true })
    await mkdir(join(claude, 'foreign'), { recursive: true })
    await writeFile(join(claude, 'wanted', 'kept.jsonl'), '{"cwd":"/work/wanted","timestamp":"2026-01-02T09:00:00Z"}\n')
    await writeFile(join(claude, 'foreign', 'removed.jsonl'), '{"cwd":"/work/foreign","timestamp":"2026-01-02T09:00:00Z"}\n')
    config.scope.recall = root
    config.recall = { memex: { root, binary, claude, clis: ['codex'], projects: ['wanted'], since: '2026-01-01', exclude: [], embeddings: true, schedule: { every: 'day', hour: 18 } } }
    await writeConfig(config)
    let called: { program: string; args: string[] } | undefined
    await runRecallIndex(config, home, (program, args) => { called = { program, args }; return 'indexed\n' }, { PATH: '' })
    expect(called?.program).toBe(binary)
    expect(called?.args).toEqual(['index', '--no-update-check', '--non-interactive', '--root', root, '--claude-path', join(root, 'scope', 'claude'), '--embeddings', '--only-source', 'claude', '--only-source', 'codex'])
    expect(await readFile(join(root, 'scope', 'claude', 'wanted', 'kept.jsonl'), 'utf8')).toContain('wanted')
    await expect(readFile(join(root, 'scope', 'claude', 'foreign', 'removed.jsonl'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  } finally { await rm(home, { recursive: true, force: true }) }
})

test('positronic recall index runs the configured binary with index as its first argument', async () => {
  const home = await mkdtemp(join(tmpdir(), 'positronic-recall-index-cli-'))
  try {
    const answers = ['nova', join(home, 'instance'), 'codex', '', '']
    const config = await questions(async () => answers.shift()!, home)
    await mkdir(config.folder, { recursive: true })
    const root = join(home, 'memex')
    const binary = join(home, 'memex-bin')
    const captured = join(home, 'arguments')
    await mkdir(root)
    await writeFile(binary, '#!/bin/sh\nprintf \'%s\\n\' "$@" > "$CAPTURE_ARGS"\n')
    await chmod(binary, 0o700)
    config.scope.recall = root
    config.recall = { memex: {
      root, binary, claude: join(root, 'claude'), clis: ['codex'], exclude: [], embeddings: true,
      schedule: { every: 'day', hour: 18 },
    } }
    await writeConfig(config)

    execFileSync(process.execPath, ['--import', 'tsx', 'apps/cli/src/bin.ts', 'recall', 'index', '--folder', config.folder], {
      cwd: process.cwd(), env: { ...process.env, HOME: home, CAPTURE_ARGS: captured }, encoding: 'utf8', timeout: 30000,
    })

    expect(await readFile(captured, 'utf8')).toBe(`index\n--no-update-check\n--non-interactive\n--root\n${root}\n--claude-path\n${join(root, 'claude')}\n--embeddings\n--only-source\nclaude\n--only-source\ncodex\n`)
  } finally { await rm(home, { recursive: true, force: true }) }
})

test('both recall job formats load the embedding model from the planned cache', () => {
  const instance = { name: 'nova', folder: '/tmp/nova', recall: { memex: { ...block('/tmp/memex'), modelCache: '/tmp/models 100%' } } }
  for (const platform of ['darwin', 'linux'] as const) {
    const files = recallJobFiles(instance, '/tmp/home', platform, '/usr/bin/node', '/tmp/positronic')
    const [file, text] = Object.entries(files).find(([path]) => !path.endsWith('.timer'))!
    expect(jobVariable(file, text, 'FASTEMBED_CACHE_DIR')).toBe('/tmp/models 100%')
    expect(jobVariable(file, text, 'HF_HOME')).toBe('/tmp/models 100%')
  }
})

async function recallInstance(home: string) {
  const answers = ['nova', join(home, 'instance'), 'codex', '', '']
  const config = await questions(async () => answers.shift()!, home)
  await mkdir(config.folder, { recursive: true })
  config.recall = { memex: { root: join(home, 'memex'), claude: join(home, 'claude'), clis: [], exclude: ['**/.private/**'], embeddings: true, schedule: { every: 'day', hour: 18 } } }
  config.scope.recall = join(home, 'memex')
  await writeConfig(config)
  return config
}

const cli = (home: string, args: string[], env: NodeJS.ProcessEnv = {}) => spawnSync(process.execPath, ['--import', 'tsx', 'apps/cli/src/bin.ts', ...args], {
  cwd: process.cwd(), encoding: 'utf8', timeout: 30000,
  env: { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_STATE_HOME: join(home, '.local', 'state'), XDG_DATA_HOME: join(home, '.local', 'share'), ...env },
})

test('recall install --dry-run prints config.toml and the job without writing or loading either', async () => {
  const home = await mkdtemp(join(tmpdir(), 'positronic-recall-dry-'))
  try {
    const bin = join(home, 'bin')
    const calls = join(home, 'scheduler-calls')
    await mkdir(bin)
    for (const tool of ['launchctl', 'systemctl', 'loginctl']) {
      await writeFile(join(bin, tool), '#!/bin/sh\nprintf "%s %s\\n" "$0" "$*" >> "$SCHEDULER_CALLS"\n')
      await chmod(join(bin, tool), 0o700)
    }
    const config = await recallInstance(home)
    const env = { PATH: `${bin}:${process.env.PATH ?? ''}`, SCHEDULER_CALLS: calls }
    const dry = cli(home, ['recall', 'install', '--folder', config.folder, '--dry-run'], env)
    expect(dry.stderr).toBe('')
    expect(dry.status).toBe(0)
    expect(dry.stdout).toContain(configTomlFor(config.recall && typeof config.recall === 'object' ? config.recall.memex : block(home)))
    expect(dry.stdout).toContain(join(home, 'memex', 'config.toml'))
    const jobs = process.platform === 'darwin' ? join(home, 'Library', 'LaunchAgents') : join(home, '.config', 'systemd', 'user')
    expect(dry.stdout).toContain(join(jobs, 'dev.positronic.nova.recall-index.'))
    expect(dry.stdout).toContain(`FASTEMBED_CACHE_DIR`)
    expect(dry.stdout).toContain(process.platform === 'darwin' ? '<key>StartCalendarInterval</key>' : 'OnCalendar=')
    await expect(readdir(jobs)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(join(home, 'memex', 'config.toml'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(calls, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })

    const bogus = cli(home, ['recall', 'install', '--folder', config.folder, '--bogus'], env)
    expect(bogus.status).not.toBe(0)
    expect(bogus.stderr).toContain('--bogus')
    await expect(readdir(jobs)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(calls, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
  } finally { await rm(home, { recursive: true, force: true }) }
})

test('positronic recall --help exits 0 with the usage that names recall', async () => {
  const home = await mkdtemp(join(tmpdir(), 'positronic-recall-help-'))
  try {
    for (const flag of ['--help', '-h']) {
      const help = cli(home, ['recall', flag])
      expect(help.status).toBe(0)
      expect(help.stdout).toContain('usage: positronic')
      expect(help.stdout).toContain('usage: positronic recall --folder <instance folder>')
      expect(help.stdout).toContain('recall install --folder <instance folder>')
    }
  } finally { await rm(home, { recursive: true, force: true }) }
})

test('a transcript with no cwd is judged on since alone, and only a project filter drops it', async () => {
  const home = await mkdtemp(join(tmpdir(), 'positronic-recall-no-cwd-'))
  try {
    const claude = join(home, 'claude')
    await mkdir(join(claude, 'loose'), { recursive: true })
    await writeFile(join(claude, 'loose', 'recent.jsonl'), '{"type":"summary"}\n{"timestamp":"2026-02-01T09:00:00Z","type":"user"}\n')
    await writeFile(join(claude, 'loose', 'old.jsonl'), '{"timestamp":"2025-12-01T09:00:00Z","type":"user"}\n')
    await writeFile(join(claude, 'loose', 'placed.jsonl'), '{"type":"summary"}\n{"cwd":"/work/wanted","timestamp":"2026-02-01T09:00:00Z"}\n')
    const instance = (projects: string[] | undefined) => ({ name: 'nova', folder: join(home, 'instance'), recall: { memex: {
      root: join(home, 'memex'), claude, clis: [], exclude: [], embeddings: true, since: '2026-01-01',
      ...(projects === undefined ? {} : { projects }), schedule: { every: 'day' as const, hour: 18 },
    } } })
    const scoped = (file: string) => readFile(join(home, 'memex', 'scope', 'claude', 'loose', file), 'utf8').then(() => true, () => false)

    await syncScope(recallPlan(instance(undefined), home)!)
    expect(await scoped('recent.jsonl')).toBe(true)
    expect(await scoped('old.jsonl')).toBe(false)
    expect(await scoped('placed.jsonl')).toBe(true)

    await syncScope(recallPlan(instance(['wanted']), home)!)
    expect(await scoped('recent.jsonl')).toBe(false)
    expect(await scoped('old.jsonl')).toBe(false)
    expect(await scoped('placed.jsonl')).toBe(true)
  } finally { await rm(home, { recursive: true, force: true }) }
})
