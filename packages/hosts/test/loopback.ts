/**
 * A second host on this machine: a stub `ssh` that runs each command with a
 * scratch HOME, a fake herdr, fixture macOS memory commands and a bare origin
 * that git reaches over the same stub. Nothing touches a real SSH server, herdr
 * socket or config folder.
 */
import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { herdrTaskRuntime } from '../../../apps/cli/src/herdr-task.js'
import type { InstallConfig } from '../../../apps/cli/src/install-config.js'
import { hostFleet, hostShell, parseHosts } from '../src/index.js'
import type { FleetOptions, LocalRuntime, Row } from '../src/index.js'
import { ORIGIN, localHost, meminfo, memoryPressure, sshHost, vmStat } from './fixtures.js'

const STUB_SSH = `#!/bin/sh
while [ $# -gt 0 ]; do
  case "$1" in
    -o) shift 2 ;;
    -*) shift ;;
    *) shift; break ;;
  esac
done
case "$*" in
  git-upload-pack*|git-receive-pack*) cd "$LOOPBACK_ORIGINS" && exec sh -c "$*" ;;
esac
if [ -f "$LOOPBACK_ROOT/down" ]; then echo "ssh: connect to host: Operation timed out" >&2; exit 255; fi
cd "$LOOPBACK_HOME" && HOME="$LOOPBACK_HOME" PATH="$LOOPBACK_BIN:$PATH" LOOPBACK_STATE="$LOOPBACK_ROOT/herdr.json" exec sh -c "$*"
`

const STUB_HERDR = `#!/usr/bin/env node
const fs = require('fs')
const root = process.env.LOOPBACK_ROOT
if (process.env.LOOPBACK_STATE && fs.existsSync(root + '/no-herdr')) { console.error('connection refused'); process.exit(1) }
const file = process.env.LOOPBACK_STATE || root + '/herdr-local.json'
const state = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { next: 1, panes: {}, agents: {}, started: [], prompts: [] }
const args = process.argv.slice(2)
const session = args.splice(0, 2)[1]
const [group, verb, ...rest] = args
const flag = (name) => rest[rest.indexOf(name) + 1]
// Written beside and renamed, so a test reading meanwhile never sees half a file.
const out = (result) => { fs.writeFileSync(file + '.' + process.pid, JSON.stringify(state)); fs.renameSync(file + '.' + process.pid, file); process.stdout.write(JSON.stringify({ result })) }
const fail = (code) => { console.error(code); process.exit(1) }
if (group === 'workspace' && verb === 'create') {
  const id = String(state.next++)
  const env = rest.flatMap((value, index) => rest[index - 1] === '--env' ? [value] : [])
  state.panes['p' + id] = { workspace: 'w' + id, cwd: flag('--cwd'), env, session }
  out({ workspace: { workspace_id: 'w' + id }, root_pane: { pane_id: 'p' + id } })
} else if (group === 'workspace' && verb === 'close') {
  for (const [pane, value] of Object.entries(state.panes)) if (value.workspace === rest[0]) delete state.panes[pane]
  out({})
} else if (group === 'agent' && verb === 'list') {
  out({ agents: Object.entries(state.agents).map(([name, pane]) => ({ name, pane_id: pane })) })
} else if (group === 'agent' && verb === 'start') {
  state.agents[rest[0]] = flag('--pane')
  state.started.push({ name: rest[0], kind: flag('--kind'), args: rest.includes('--') ? rest.slice(rest.indexOf('--') + 1) : [] })
  out({})
} else if (group === 'agent' && verb === 'get') {
  if (!state.agents[rest[0]]) fail('agent_not_found')
  out({ agent: { name: rest[0], pane_id: state.agents[rest[0]], agent_status: 'idle' } })
} else if (group === 'agent' && verb === 'prompt') {
  state.prompts.push({ name: rest[0], text: rest[1] })
  out({})
} else if (group === 'agent' && verb === 'send-keys') {
  out({})
} else if (group === 'pane' && verb === 'list') {
  out({ panes: Object.keys(state.panes).map((pane) => ({ pane_id: pane })) })
} else if (group === 'pane' && verb === 'read') {
  out({ text: 'working' })
} else if (group === 'pane' && verb === 'close') {
  delete state.panes[rest[0]]
  for (const [name, pane] of Object.entries(state.agents)) if (pane === rest[0]) delete state.agents[name]
  out({})
} else fail('unknown command')
`

const reading = (name: string) => `#!/bin/sh\ncat "$LOOPBACK_ROOT/${name}"\n`

export type HerdrState = {
  readonly panes: Record<string, { readonly cwd: string; readonly env: readonly string[]; readonly session: string }>
  readonly agents: Record<string, string>
  readonly started: readonly { readonly name: string; readonly kind: string; readonly args: readonly string[] }[]
  readonly prompts: readonly { readonly name: string; readonly text: string }[]
}

async function stubs(root: string, bin: string): Promise<void> {
  const files: Record<string, string> = {
    ssh: STUB_SSH, herdr: STUB_HERDR, vm_stat: reading('vm_stat'), memory_pressure: reading('memory_pressure'),
    sysctl: reading('level'), uname: '#!/bin/sh\necho Darwin\n',
    claude: '#!/bin/sh\n', codex: '#!/bin/sh\n',
  }
  await mkdir(bin, { recursive: true })
  await writeFile(join(bin, 'package.json'), '{"type":"commonjs"}\n')
  for (const [name, body] of Object.entries(files)) {
    await writeFile(join(bin, name), body)
    await chmod(join(bin, name), 0o755)
  }
  await symlink(process.execPath, join(bin, 'node'))
  await writeFile(join(root, 'level'), '1\n')
  await writeFile(join(root, 'vm_stat'), vmStat(8192))
  await writeFile(join(root, 'memory_pressure'), memoryPressure(75))
}

/** A fake of this machine's pane runtime, so no test reaches a real one. */
function localRuntime() {
  const agents = new Map<string, string>()
  const prompts: { name: string; text: string }[] = []
  const closed: string[] = []
  const runtime: LocalRuntime = {
    probe: async () => {},
    hasAgent: (name) => agents.has(name),
    launch: async (request) => { agents.set(request.name!, `local-${request.name!}`); return { runner: `local-${request.name!}` } },
    sendPrompt: async (name, text) => { prompts.push({ name, text }) },
    sendKeys: async () => {},
    closeWorkspace: async (name) => { closed.push(name); agents.delete(name) },
    stopTurn: async () => {},
    observePane: async (pane) => [...agents.values()].includes(pane) ? { kind: 'open', screen: 'local' } : { kind: 'closed' },
  }
  return { runtime, agents, prompts, closed }
}

/** An origin with one commit on `work`, and this machine's checkout of it. */
async function repository(root: string, env: Record<string, string>) {
  const origins = join(root, 'origins')
  const bare = join(origins, 'work', 'repo.git')
  const checkout = join(env['HOME']!, 'repo')
  await mkdir(bare, { recursive: true })
  const git = (args: readonly string[], cwd: string): string =>
    execFileSync('git', [...args], { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  git(['init', '-q', '--bare', '--initial-branch=work'], bare)
  git(['init', '-q', '--initial-branch=work', checkout], root)
  await writeFile(join(checkout, 'README.md'), 'a repository\n')
  git(['add', 'README.md'], checkout)
  git(['commit', '-q', '--no-gpg-sign', '-m', 'first'], checkout)
  git(['remote', 'add', 'origin', ORIGIN], checkout)
  git(['push', '-q', 'origin', 'work'], checkout)
  return { git, bare, checkout }
}

export type LoopbackOptions = { readonly hosts?: readonly unknown[]; readonly localMiB?: number }

export async function loopback(options: LoopbackOptions = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'positronic-hosts-')))
  const [bin, remoteHome, home, state] = ['bin', 'remote-home', 'home', 'state'].map((name) => join(root, name)) as [string, string, string, string]
  await Promise.all([remoteHome, home, state].map((folder) => mkdir(folder, { recursive: true })))
  await stubs(root, bin)
  const env: Record<string, string> = {
    PATH: `${bin}:${process.env['PATH'] ?? ''}`, HOME: home, GIT_SSH_COMMAND: join(bin, 'ssh'), GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
    LOOPBACK_ROOT: root, LOOPBACK_HOME: remoteHome, LOOPBACK_BIN: bin, LOOPBACK_ORIGINS: join(root, 'origins'),
  }
  const repo = await repository(root, env)
  const hosts = parseHosts(options.hosts ?? [localHost(), sshHost()])
  const local = localRuntime()
  const clock = { now: Date.parse('2026-01-05T10:00:00Z') }
  const ssh = hostShell(env)
  const memory = { localMiB: options.localMiB ?? 4000 }
  const config = { name: 'sample', session: 'sample' } as InstallConfig
  const fleetOptions: FleetOptions = {
    hosts, instance: 'sample', session: 'sample', stateDirectory: state, localRoots: [home, state],
    local: local.runtime, herdrPanes: (run) => herdrTaskRuntime(config, run),
    shell: (host, script, timeout) => host.reach.kind === 'local' ? meminfo(memory.localMiB) : ssh(host, script, timeout),
    git: repo.git, now: () => clock.now,
  }
  const row = (task: string, over: Partial<Row> = {}): Row => ({
    task, cwd: repo.checkout, usesLocalProgress: false, needs: { kind: 'claude', sourceFiles: false, poolSettings: false, env: {} },
    prompt: 'Add a line to README.md.', ...over,
  })
  return {
    ...repo, root, home, remoteHome, state, env, hosts, local, clock, memory, row, ssh,
    options: fleetOptions,
    fleet: hostFleet(fleetOptions),
    /** The second host stops or resumes answering. */
    down: async (down: boolean) => down ? writeFile(join(root, 'down'), '') : rm(join(root, 'down'), { force: true }),
    set: (name: 'vm_stat' | 'memory_pressure' | 'level' | 'no-herdr', body: string) => writeFile(join(root, name), body),
    herdr: async (): Promise<HerdrState> => existsSync(join(root, 'herdr.json'))
      ? JSON.parse(await readFile(join(root, 'herdr.json'), 'utf8')) as HerdrState
      : { panes: {}, agents: {}, started: [], prompts: [] },
    // A stub started just before the caller stopped may still be writing, so a refused removal is tried again.
    cleanup: () => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }),
  }
}

export type Loopback = Awaited<ReturnType<typeof loopback>>

/** Start `task` the way the daemon does: place, launch, send the brief. */
export async function start(world: Loopback, task: string, harness: 'claude-code' | 'codex' = 'claude-code') {
  const placement = await world.fleet.place(world.row(task, harness === 'codex' ? { needs: { kind: 'codex', sourceFiles: false, poolSettings: false, env: {} } } : {}))
  if (placement.kind !== 'place') throw new Error(placement.why)
  const request = {
    name: task, harness, command: harness === 'codex' ? 'codex' : 'claude',
    args: harness === 'codex' ? ['--approve-for-me', '--add-dir', '/somewhere/here/.git/objects'] : ['--model', 'a-model'],
    env: { CLAUDE_CONFIG_DIR: join(world.home, '.claude'), CODEX_HOME: join(world.home, '.codex') }, cwd: world.checkout,
  }
  const launched = await world.fleet.runtime.launch(request)
  await world.fleet.runtime.sendPrompt(task, 'Add a line to README.md.')
  return { host: placement.host, runner: launched.runner, request }
}

/** What the remote agent does when it finishes: commit, push, then write its sentinel. */
export async function finish(world: Loopback, task: string, sentinel?: string): Promise<{ path: string; checkout: string }> {
  const prompt = (await world.herdr()).prompts.find((entry) => entry.name === task)!.text
  const path = /write the sentinel, the only evidence you finished, to (\S+),/.exec(prompt)![1]!
  const checkout = /This task runs on another host, in (\S+)\. These/.exec(prompt)![1]!
  await writeFile(join(checkout, 'done.txt'), `${task}\n`)
  world.git(['add', 'done.txt'], checkout)
  world.git(['commit', '-q', '--no-gpg-sign', '-m', task], checkout)
  world.git(['push', '-q', 'origin', 'work'], checkout)
  await writeFile(path, sentinel ?? JSON.stringify({
    task, finished_at: '2026-01-05T10:05:00Z', elapsed_minutes: 5, status: 'done', outcome: 'added the line', next: null,
    produced: [], checks: [{ kind: 'self-check', name: 'file exists', result: 'passed', evidence: 'ls done.txt' }],
  }))
  return { path, checkout }
}
