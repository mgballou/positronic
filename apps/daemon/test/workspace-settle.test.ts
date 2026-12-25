import { execFile as callbackExecFile } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { expect, it } from 'vitest'

import type { Decided } from '../../../packages/deciding/src/index.js'
import { machineLocks } from '../../../packages/locks/src/index.js'
import { WeeklyScheduleSchema } from '../../../packages/records/src/index.js'
import { weeklyQueueFile } from '../../../packages/runtime/src/weekly-files.js'
import { questions, writeConfig } from '../../cli/src/install-config.js'
import { boot } from '../src/main.js'
import { WeeklyController } from '../src/weekly.js'
import { healthy, templateInput } from './fixtures/weekly.js'

const execFile = promisify(callbackExecFile)

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFile('git', args, { cwd, encoding: 'utf8' })
  return stdout.trim()
}

async function initTrackedRepo(folder: string, options: { readonly remoteUrl?: string; readonly aheadCommits?: number } = {}) {
  await git(folder, 'init', '-b', 'main')
  await git(folder, 'config', 'user.name', 'Test User')
  await git(folder, 'config', 'user.email', 'test@example.invalid')
  await git(folder, 'config', 'commit.gpgsign', 'false')
  await writeFile(join(folder, 'notes.md'), 'initial\n')
  await git(folder, 'add', '.')
  await git(folder, 'commit', '-m', 'initial')
  const head = await git(folder, 'rev-parse', 'HEAD')
  await git(folder, 'remote', 'add', 'origin', options.remoteUrl ?? 'ssh://example.invalid/repo.git')
  await git(folder, 'update-ref', 'refs/remotes/origin/main', head)
  await git(folder, 'config', 'branch.main.remote', 'origin')
  await git(folder, 'config', 'branch.main.merge', 'refs/heads/main')
  for (let i = 0; i < (options.aheadCommits ?? 0); i += 1) {
    await writeFile(join(folder, `ahead-${i}.md`), `commit ${i}\n`)
    await git(folder, 'add', `ahead-${i}.md`)
    await git(folder, 'commit', '-m', `ahead ${i}`)
  }
}

async function makeLockedSshScript(scratch: string) {
  const logPath = join(scratch, 'ssh-calls.log')
  const scriptPath = join(scratch, 'locked-ssh.sh')
  await writeFile(logPath, '')
  await writeFile(scriptPath, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${logPath}"\nprintf 'Permission denied (publickey). VAULT_LOCKED\\n' >&2\nexit 255\n`)
  await chmod(scriptPath, 0o755)
  return {
    scriptPath,
    calls: async () => (await readFile(logPath, 'utf8')).split('\n').filter(Boolean),
  }
}

async function setupGitInstance(prefix: string, options: { readonly remoteUrl?: string; readonly aheadCommits?: number } = {}) {
  const scratch = await mkdtemp(join(tmpdir(), prefix))
  const home = join(scratch, 'home')
  const folder = join(scratch, 'instance')
  const state = join(scratch, 'state')
  await Promise.all([mkdir(home), mkdir(folder), mkdir(state)])
  const answers = ['nova', folder, 'codex', '', '']
  const config = await questions(async () => answers.shift()!, home)
  config.lanes.push({ name: 'night', at: '23:00', until: '08:00', on: true })
  await writeConfig(config)
  await initTrackedRepo(folder, options)
  const ssh = await makeLockedSshScript(scratch)
  const env = { ...process.env, HOME: home, XDG_STATE_HOME: state, GIT_SSH_COMMAND: ssh.scriptPath }
  const locks = () => machineLocks({ instance: config.name, root: join(state, 'positronic', 'machine', 'locks') })
  return { scratch, home, folder, state, config, ssh, env, locks }
}

const remoteCases = [
  { remote: 'current', outcome: 'up-to-date' },
  { remote: 'deleted', outcome: 'pushed' },
  { remote: 'refused', outcome: 'refused' },
] as const

async function localReceiver(fx: Awaited<ReturnType<typeof setupGitInstance>>, remote: typeof remoteCases[number]['remote']) {
  const receiver = join(fx.scratch, 'receiver.git')
  await git(fx.folder, 'init', '--bare', '-b', 'main', receiver)
  await git(fx.folder, 'remote', 'set-url', 'origin', receiver)
  await git(fx.folder, 'push', 'origin', 'main')
  if (remote !== 'current') await git(receiver, 'update-ref', '-d', 'refs/heads/main')
  if (remote === 'refused') {
    const hook = join(fx.folder, '.git', 'hooks', 'pre-push')
    await writeFile(hook, "#!/bin/sh\necho 'Permission denied (publickey).' >&2\nexit 1\n", { mode: 0o755 })
  }
  return receiver
}

async function expectRemoteRef(folder: string, receiver: string, refused: boolean) {
  const head = await git(folder, 'rev-parse', 'HEAD')
  expect(await git(folder, 'ls-remote', receiver, 'refs/heads/main')).toBe(refused ? '' : head + '\trefs/heads/main')
}

it.each(remoteCases)('settles a $remote remote at daemon recap publication as $outcome', async ({ remote, outcome }) => {
  const fx = await setupGitInstance('positronic-settle-uptodate-')
  const receiver = await localReceiver(fx, remote)
  const session = await boot(['--config', fx.folder, '--lane', 'night', '--run', 'settle-uptodate'], fx.env, { locks: fx.locks() })
  try {
    const publish: Decided = { phase: 'reporting', events: [], commands: [{ kind: 'publish', recap: 'night' }] }
    await session.dispatch(publish)

    const events = await session.log.events()
    expect(events.filter((event) => event.kind === 'workspace.settled')).toEqual([
      expect.objectContaining({ kind: 'workspace.settled', dirty: [], push: expect.objectContaining({ kind: outcome }) }),
    ])
    expect(await fx.ssh.calls()).toEqual([])
    const recap = JSON.parse(await readFile(join(fx.state, 'positronic', 'nova', 'recaps', 'settle-uptodate.json'), 'utf8')) as {
      settled?: { push?: { kind?: string } }
    }
    expect(recap.settled?.push?.kind).toBe(outcome)
    await expectRemoteRef(fx.folder, receiver, remote === 'refused')
  } finally {
    await session.close()
    await rm(fx.scratch, { recursive: true, force: true })
  }
})

it('invokes push and records credentials-locked when the workspace branch is ahead of upstream', async () => {
  const fx = await setupGitInstance('positronic-settle-ahead-', { aheadCommits: 1 })
  const session = await boot(['--config', fx.folder, '--lane', 'night', '--run', 'settle-ahead'], fx.env, { locks: fx.locks() })
  try {
    const publish: Decided = { phase: 'reporting', events: [], commands: [{ kind: 'publish', recap: 'night' }] }
    await session.dispatch(publish)

    const events = await session.log.events()
    expect(events).toContainEqual(expect.objectContaining({
      kind: 'workspace.settled',
      push: expect.objectContaining({ kind: 'credentials-locked', detail: expect.stringContaining('VAULT_LOCKED') }),
    }))
    expect((await fx.ssh.calls()).length).toBeGreaterThan(0)
  } finally {
    await session.close()
    await rm(fx.scratch, { recursive: true, force: true })
  }
})

it.each(remoteCases)('settles a $remote remote before weekly run.ended as $outcome', async ({ remote, outcome }) => {
  const fx = await setupGitInstance('positronic-weekly-settle-')
  const receiver = await localReceiver(fx, remote)
  const queue = join(fx.scratch, 'queue.json')
  const directory = join(fx.state, 'positronic', 'nova', 'schedule', 'night')
  await weeklyQueueFile.write(queue, { rows: [] })
  let now = Date.parse('2026-11-08T09:00:00Z')
  const controller = await WeeklyController.open({
    config: fx.config,
    lane: 'night',
    template: WeeklyScheduleSchema.parse(templateInput),
    queue,
    directory,
    env: fx.env,
    dependencies: {
      now: () => now,
      readDevice: async () => healthy,
      notify: async () => undefined,
      daemon: { locks: fx.locks(), sendPrompt: async () => undefined, observePane: async () => ({ kind: 'open', screen: 'ok' }) },
    },
  })
  try {
    await controller.tick()
    now = Date.parse('2026-11-08T13:01:00Z')
    await controller.tick()

    const logPath = join(fx.state, 'positronic', 'nova', 'runs', 'weekly-night-2026-11-08-unity', 'log.jsonl')
    const events = (await readFile(logPath, 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line) as { kind: string; push?: unknown })
    const settledIndex = events.findIndex((event) => event.kind === 'workspace.settled')
    const endedIndex = events.findIndex((event) => event.kind === 'run.ended')
    expect(settledIndex).toBeGreaterThan(-1)
    expect(endedIndex).toBeGreaterThan(settledIndex)
    expect(events[settledIndex]).toMatchObject({ kind: 'workspace.settled', push: { kind: outcome } })
    await expectRemoteRef(fx.folder, receiver, remote === 'refused')
    expect(await fx.ssh.calls()).toEqual([])
  } finally {
    await controller.close()
    await rm(fx.scratch, { recursive: true, force: true })
  }
})
