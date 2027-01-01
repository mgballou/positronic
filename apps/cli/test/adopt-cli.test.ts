import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { cp, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { defaultLocksRoot, machineLocks } from '@positronic/locks'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { runClaimResource } from '../../daemon/src/claim.js'
import { shellQuote } from '../src/repair-command.js'
import { readConfig } from '../src/install-config.js'
import { directoryQueue, treeHashes, writeTree } from './adopt-directory-queue-cli.draft.js'

const fixture = fileURLToPath(new URL('./fixtures/adopt', import.meta.url))
const bin = fileURLToPath(new URL('../src/bin.ts', import.meta.url))
const tsx = fileURLToPath(new URL('../../../node_modules/.bin/tsx', import.meta.url))
const exec = promisify(execFile)
const box = { root: '', folder: '' }

beforeEach(async () => {
  box.root = await mkdtemp(join(tmpdir(), 'positronic-adopt-cli-'))
  box.folder = join(box.root, 'instance')
  await cp(fixture, box.folder, { recursive: true })
})

afterEach(async () => {
  await rm(box.root, { recursive: true, force: true })
})

/** Keep the CLI on scratch paths without inheriting harness addresses. */
const run = (args: string[]) => exec(tsx, [bin, ...args], { env: {
  PATH: process.env['PATH'] ?? '',
  HOME: join(box.root, 'home'),
  XDG_STATE_HOME: join(box.root, 'state'),
  XDG_CONFIG_HOME: join(box.root, 'config'),
  XDG_CACHE_HOME: join(box.root, 'cache'),
  XDG_DATA_HOME: join(box.root, 'data'),
  TZ: 'UTC',
} })

const usage = 'usage: positronic init --adopt <instance folder> --backup <backup folder> [--path-map <file>] [--dry-run]\n'
const findings = (vault = 'missing', proof = 'backup: 5 files match across positronic.config.json, queue.json, skills, var; no generated paths omitted'): string[] => [
  'found config: positronic.config.json',
  'missing legacy config: assistant.config.json',
  'found queue: queue.json',
  'found skills: skills',
  `${vault} vault: vault`,
  'found engine state: var',
  'missing release marker: .positronic-version',
  proof,
  `state: ${join(box.root, 'state', 'positronic', 'sample')}`,
  '',
]

describe('positronic init --adopt', () => {
  it('adopts a copied fixture and prints its findings', async () => {
    const { stdout } = await run(['init', '--adopt', box.folder, '--backup', fixture])
    const manifest = JSON.parse(await readFile(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')) as { version: string }

    expect(stdout).toBe(findings().join('\n'))
    expect(await readFile(join(box.folder, '.positronic-version'), 'utf8')).toBe(`${manifest.version}\n`)
  })

  it('prints the same findings in dry-run without writing a release marker', async () => {
    const { stdout } = await run(['init', '--adopt', box.folder, '--backup', fixture, '--dry-run'])

    expect(stdout).toBe(findings().join('\n'))
    await expect(readdir(box.folder)).resolves.not.toContain('.positronic-version')
  })

  it('prints its usage and exits 0 for --help', async () => {
    const { stdout } = await run(['init', '--adopt', '--help'])

    expect(stdout.replace(/\n +/g, ' ')).toContain(usage.trim().replace('usage: ', ''))
  })

  it.each([
    { args: ['init', '--adopt', '--backup', fixture] },
    { args: ['init', '--adopt', '/neutral/sample'] },
    { args: ['init', '--adopt', '/neutral/sample', '--backup', fixture, '--unexpected'] },
    { args: ['init', '--adopt', '/neutral/sample', '/neutral/other', '--backup', fixture] },
  ])('prints usage and exits 1 for unsupported arguments: $args', async ({ args }) => {
    const failed = await run(args).then(
      () => null,
      (thrown: unknown) => thrown as { code?: number; stderr?: string },
    )

    expect(failed?.code).toBe(1)
    expect(failed?.stderr).toBe(usage)
  })
})

async function adoptLegacyForShell() {
  const backup = fileURLToPath(new URL('./fixtures/adopt-legacy', import.meta.url))
  const folder = join(box.root, "adopted instance's folder")
  await cp(backup, folder, { recursive: true })
  const adopted = await run(['init', '--adopt', folder, '--backup', backup])
  expect(adopted.stderr).toBe('')
  const config = await readConfig(folder)
  expect(config.runtime).toBeUndefined()

  const tools = join(box.root, "tool's bin")
  await mkdir(tools)
  await writeFile(join(tools, 'positronic'), `#!/bin/sh
if [ "$STUB_REFUSE_PATH" = '1' ]; then exit 98; fi
exec ${shellQuote(tsx)} ${shellQuote(bin)} "$@"
`, { mode: 0o755 })
  await writeFile(join(tools, 'herdr'), `#!/bin/sh
case " $* " in
    *" workspace list "*) printf '%s\\n' '{}' ;;
    *" agent list "*) printf '%s\\n' "$STUB_AGENTS" ;;
    *) exit 99 ;;
  esac
`, { mode: 0o755 })
  const agents = [
    { name: config.name, agent: config.chat.harness, cwd: folder, interactive_ready: true },
    { name: `${config.name}-runner`, agent: 'claude', cwd: folder },
  ]
  const env = {
    HOME: join(box.root, 'home'),
    XDG_STATE_HOME: join(box.root, 'state'),
    XDG_CONFIG_HOME: join(box.root, 'config'),
    XDG_CACHE_HOME: join(box.root, 'cache'),
    XDG_DATA_HOME: join(box.root, 'data'),
    PATH: `${tools}:${process.env['PATH'] ?? ''}`,
    STUB_AGENTS: JSON.stringify({ result: { agents } }),
  }
  const shell = (recipe: string, overrides?: NodeJS.ProcessEnv) =>
    exec('/bin/sh', ['-c', recipe], { env: { ...env, ...overrides }, timeout: 15_000 })
  // Pasted recipes must name the invoked CLI, even if the PATH command is now stale.
  const paste = (recipe: string) => shell(recipe, { STUB_REFUSE_PATH: '1' })
  return { config, env, folder, shell, paste }
}

it('runs the Restart recipe from a shell after adopting a legacy instance without a runtime', async () => {
  const { folder, shell, paste } = await adoptLegacyForShell()
  const started = await shell(`positronic start --folder ${shellQuote(folder)}`)
  const restart = started.stdout.split('\n').find(line => line.startsWith('Restart: '))?.slice('Restart: '.length)
  expect(restart).toBeTruthy()
  const restarted = await paste(restart!)
  expect(restarted.stdout).toBe(started.stdout)
}, 30_000)

it.each(['Retry', 'Resume'])('runs the handoff %s repair from a shell after adoption', async label => {
  const { folder, shell, paste } = await adoptLegacyForShell()
  const project = join(box.root, 'non-repository')
  await mkdir(project)
  const chainFile = join(box.root, 'chain.json')
  await writeFile(chainFile, JSON.stringify({ steps: [{ repo: project, ask: 'Sample task' }] }))
  const command = label === 'Retry'
    ? `handoff ${shellQuote(project)} --ask 'Sample task'`
    : `handoff chain start --file ${shellQuote(chainFile)}`
  const failed = await shell(`positronic ${command} --folder ${shellQuote(folder)}`).catch((error: Failed) => error)
  expect(failed).toMatchObject({ code: 1, stderr: expect.stringContaining('not a git repository') })
  const [failureLine, ...lines] = failed.stderr!.split('\n')
  expect(failureLine).toBeTruthy()
  const prefix = `${label}: `
  const recipe = lines.find(line => line.startsWith(prefix))?.slice(prefix.length)
  expect(recipe).toBeTruthy()
  // The same handoff or chain should reach the same launch failure.
  await expect(paste(recipe!)).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining(failureLine!) })
}, 30_000)

it('runs the live-claim Stop repair from a shell after adoption', async () => {
  const { config, env, folder, shell, paste } = await adoptLegacyForShell()
  const run = 'sample-run'
  const locks = machineLocks({ instance: config.name, root: defaultLocksRoot(env) })
  const claim = await locks.acquire({ kind: 'resource', resource: runClaimResource(config.name, run) }, { wait: 0 })
  if (claim.kind !== 'held') throw new Error('Could not acquire the fixture run claim')
  try {
    const refused = await shell(`positronic run end ${run} --folder ${shellQuote(folder)}`).catch((error: Failed) => error)
    expect(refused).toMatchObject({ code: 1, stderr: expect.stringContaining('held by a live daemon') })
    const recipe = refused.stderr?.split('stop it with ')[1]?.trim()
    expect(recipe).toBeTruthy()
    const { stdout } = await paste(recipe!)
    expect(JSON.parse(await readFile(stdout.trim(), 'utf8'))).toMatchObject({ kind: 'control', verb: 'stop', runId: run })
  } finally {
    await claim.lock.release()
  }
}, 30_000)

const CONFIG_SECRET = 'xoxb-CONFIG-SECRET-0101'
const NOTE_SECRET = 'api_key=sk-live-NOTE-SECRET-0202'
const VAULT_SECRET = 'sk-live-VAULT-WRITER-SECRET-0303'
const RUNTIME_SECRET = 'ghp_RUNTIME_WRITER_SECRET_0404'
const secrets = [CONFIG_SECRET, NOTE_SECRET, VAULT_SECRET, RUNTIME_SECRET, 'SECRET']

/** Publish complete file versions and acknowledge the first write after backup capture. */
const WRITER = `
const { renameSync, writeFileSync } = require('node:fs')
const [path, draft, secret] = process.argv.slice(1)
let n = 0
function publish() {
  writeFileSync(draft, JSON.stringify({ token: secret, n: ++n }) + '\\n')
  renameSync(draft, path)
}
function keepWriting() {
  publish()
  setImmediate(keepWriting)
}
publish()
process.send('ready')
process.once('message', () => {
  publish()
  process.send('advanced')
  setImmediate(keepWriting)
})
`

const exists = (path: string): Promise<boolean> => stat(path).then(() => true, () => false)

async function startWriter(path: string, secret: string): Promise<{ advance(): Promise<void>; stop(): Promise<void> }> {
  // The draft stays outside both inventory roots, on the same filesystem as the published file.
  const draft = join(box.root, 'writer-draft')
  const child = spawn(process.execPath, ['-e', WRITER, path, draft, secret], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
  const exited = once(child, 'exit')
  async function checkpoint(expected: string): Promise<void> {
    const [message] = await Promise.race([
      once(child, 'message'),
      exited.then(() => { throw new Error(`fixture writer exited before ${expected}`) }),
    ])
    if (message !== expected) throw new Error(`fixture writer missed ${expected}`)
  }
  async function stop(): Promise<void> {
    child.kill('SIGKILL')
    await exited
  }
  try { await checkpoint('ready') } catch (error) { await stop(); throw error }
  return {
    async advance() {
      const advanced = checkpoint('advanced')
      child.send('advance')
      await advanced
    },
    stop,
  }
}

/** Every regular file below a folder, by relative path, with the hash of its bytes; skip paths the writer owns. */
async function snapshot(root: string, skip: readonly string[] = [], prefix = ''): Promise<Record<string, string>> {
  const result: Record<string, string> = {}
  for (const entry of await readdir(join(root, prefix), { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name
    if (skip.includes(path)) continue
    if (entry.isDirectory()) Object.assign(result, { [`${path}/`]: 'dir' }, await snapshot(root, skip, path))
    else result[path] = createHash('sha256').update(await readFile(join(root, path))).digest('hex')
  }
  return result
}

type Failed = { code?: number; stdout?: string; stderr?: string }
const failure = (args: string[]) => run(args).then(() => null, (thrown: unknown) => thrown as Failed)

describe('positronic init --adopt against a source that a live process is still writing', () => {
  const backup = () => join(box.root, 'backup')
  const home = () => join(box.root, 'home')
  const copied = () => join(box.root, 'state', 'positronic', 'sample')
  const fence = () => join(box.root, 'state', 'positronic', 'machine', 'cutover', 'sample.json')

  /** A secret-bearing config value and vault note, the kind a real instance holds. */
  beforeEach(async () => {
    const config = JSON.parse(await readFile(join(box.folder, 'positronic.config.json'), 'utf8')) as Record<string, unknown>
    await writeFile(
      join(box.folder, 'positronic.config.json'),
      `${JSON.stringify({ ...config, taskAgents: { default: { env: { WEBHOOK_TOKEN: CONFIG_SECRET } } } }, null, 2)}\n`,
    )
    await mkdir(join(box.folder, 'vault'))
    await writeFile(join(box.folder, 'vault', 'note.md'), `${NOTE_SECRET}\n`)
    await mkdir(home())
  })

  async function retryWithFreshBackup(): Promise<void> {
    const freshBackup = join(box.root, 'fresh-backup')
    await cp(box.folder, freshBackup, { recursive: true })
    const { stdout } = await run(['init', '--adopt', box.folder, '--backup', freshBackup])

    expect(stdout).toBe(
      findings(
        'found',
        'backup: 7 files match across positronic.config.json, queue.json, skills, vault, var; no generated paths omitted',
      ).join('\n'),
    )
    expect(await exists(join(box.folder, '.positronic-version'))).toBe(true)
    expect(await snapshot(copied())).toEqual(await snapshot(join(box.folder, 'var')))
    expect(await exists(fence())).toBe(false)
  }

  function expectNoSecret(failed: Failed | null): void {
    for (const secret of secrets) expect(`${failed?.stdout ?? ''}${failed?.stderr ?? ''}`).not.toContain(secret)
  }

  it('refuses a vault note changed after backup capture, then adopts a fresh backup once the writer stops', async () => {
    const writer = await startWriter(join(box.folder, 'vault', 'journal.md'), VAULT_SECRET)
    try {
      await cp(box.folder, backup(), { recursive: true })
      const before = { instance: await snapshot(box.folder, ['vault/journal.md']), backup: await snapshot(backup()) }
      await writer.advance()

      const failed = await failure(['init', '--adopt', box.folder, '--backup', backup()])

      expect(failed?.code).toBe(1)
      expect(failed?.stdout).toBe('')
      expect(failed?.stderr).toMatch(
        /^Error: (source changed while the backup was verified: vault\/journal\.md|vault inventory\/hash mismatch: journal\.md) \(hash differs\); fix: stop the old owner, take a fresh backup between runs, and run adoption again; nothing was changed\n$/,
      )
      expectNoSecret(failed)
      expect(await snapshot(box.folder, ['vault/journal.md'])).toEqual(before.instance)
      expect(await snapshot(backup())).toEqual(before.backup)
      expect(await exists(join(box.root, 'state'))).toBe(false)
      expect(await readdir(home())).toEqual([])
    } finally {
      await writer.stop()
    }
    await retryWithFreshBackup()
  }, 30_000)

  it('refuses engine state changed after backup capture before copying, then adopts a fresh backup', async () => {
    const writer = await startWriter(join(box.folder, 'var', 'heartbeat.json'), RUNTIME_SECRET)
    try {
      await cp(box.folder, backup(), { recursive: true })
      const before = { instance: await snapshot(box.folder, ['var/heartbeat.json']), backup: await snapshot(backup()) }
      await writer.advance()

      const failed = await failure(['init', '--adopt', box.folder, '--backup', backup()])

      expect(failed?.code).toBe(1)
      expect(failed?.stdout).toBe('')
      expect(failed?.stderr).toMatch(
        /^Error: (source changed while the backup was verified: var\/heartbeat\.json|var inventory\/hash mismatch: heartbeat\.json) \(hash differs\); fix: stop the old owner, take a fresh backup between runs, and run adoption again; nothing was changed\n$/,
      )
      expectNoSecret(failed)
      expect(await snapshot(box.folder, ['var/heartbeat.json'])).toEqual(before.instance)
      expect(await snapshot(backup())).toEqual(before.backup)
      expect(await exists(copied())).toBe(false)
      expect(await exists(fence())).toBe(false)
      expect(await readdir(home())).toEqual([])
    } finally {
      await writer.stop()
    }
    await retryWithFreshBackup()
  }, 30_000)
})

describe('positronic init --adopt with directory queues', () => {
  let dirInstance = ''
  let dirBackup = ''

  beforeEach(async () => {
    dirInstance = join(box.root, 'dir-instance')
    dirBackup = join(box.root, 'dir-backup')
    await cp(fixture, dirInstance, { recursive: true })
    await rm(join(dirInstance, 'queue.json'))
    const configPath = join(dirInstance, 'positronic.config.json')
    const config = JSON.parse(await readFile(configPath, 'utf8')) as Record<string, unknown>
    config['lanes'] = [
      { name: 'night', at: '23:00', until: '07:00', on: false },
      { name: 'noon', at: '12:00', until: '18:00', on: false },
    ]
    await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`)
    await writeTree(dirInstance, directoryQueue)
    await cp(dirInstance, dirBackup, { recursive: true })
  })

  const expectedDirectoryFindings = (): string[] => [
    'found config: positronic.config.json',
    'missing legacy config: assistant.config.json',
    'missing queue: queue.json',
    'found skills: skills',
    'missing vault: vault',
    'found engine state: var',
    'missing release marker: .positronic-version',
    'queue lane night: 2 files, 3 rows',
    'queue lane noon: 1 file, 1 row',
    'queue row night-third: lane night, status queued, after night-second, at queue/night/21-more-night.json#1',
    'queue row night-first: lane night, status done, after none, at queue/night/tasks.json#1',
    'queue row night-second: lane night, status queued, after night-first, at queue/night/tasks.json#2',
    'queue row noon-first: lane noon, status queued, after night-first, at queue/noon/tasks.json#1',
    'queue row pending-first: lane pending, status pending, after noon-first, at queue/pending/pending-first.json#1',
    'completion night-first: status done, at var/dispatch/done/night-first.json',
    // These fixture rows name no `budget_minutes`, so the daemon's queue loader would refuse them; the dry run says so.
    ...['night-third at queue/night/21-more-night.json#1', 'night-second at queue/night/tasks.json#2', 'noon-first at queue/noon/tasks.json#1', 'pending-first at queue/pending/pending-first.json#1']
      .map(at => `queue row ${at.replace(' at ', ': the daemon would refuse it at ')}: minutes: Invalid input: expected number, received undefined`),
    'backup: 9 files match across positronic.config.json, queue, skills, var; no generated paths omitted',
    `state: ${join(box.root, 'state', 'positronic', 'sample')}`,
    '',
  ]

  it('prints preflight inventory in dry-run without modifying the directory queue', async () => {
    const beforeHashes = await treeHashes(dirInstance)
    const { stdout } = await run(['init', '--adopt', dirInstance, '--backup', dirBackup, '--dry-run'])

    expect(stdout).toBe(expectedDirectoryFindings().join('\n'))
    await expect(readdir(dirInstance)).resolves.not.toContain('.positronic-version')
    expect(await treeHashes(dirInstance)).toEqual(beforeHashes)
  })

  it('adopts a directory queue instance preserving queue files and moving completion records to state', async () => {
    const queueBefore = await treeHashes(join(dirInstance, 'queue'))
    const { stdout } = await run(['init', '--adopt', dirInstance, '--backup', dirBackup])
    const manifest = JSON.parse(await readFile(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')) as { version: string }

    expect(stdout).toBe(expectedDirectoryFindings().join('\n'))
    expect(await readFile(join(dirInstance, '.positronic-version'), 'utf8')).toBe(`${manifest.version}\n`)

    // Directory queue files must be preserved byte-identical.
    expect(await treeHashes(join(dirInstance, 'queue'))).toEqual(queueBefore)

    // Completion record reaches the state folder intact.
    const stateFolder = join(box.root, 'state', 'positronic', 'sample')
    const completionText = await readFile(join(stateFolder, 'dispatch/done/night-first.json'), 'utf8')
    const originalText = await readFile(join(dirInstance, 'var/dispatch/done/night-first.json'), 'utf8')
    expect(completionText).toBe(originalText)
    expect(JSON.parse(completionText)).toMatchObject({
      task: 'night-first',
      status: 'done',
      outcome: 'Fixture completed.',
    })
  })
})
