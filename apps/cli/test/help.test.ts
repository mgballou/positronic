import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { repository } from '@positronic/runtime'
import { absPath, instant, laneId, runId } from '@positronic/deciding'
import { FileEventLog } from '../../../packages/store/src/file-event-log.js'
import { CONTROL_VERBS } from '@positronic/records'
import { afterAll, expect, it } from 'vitest'
import { readConfig, writeConfig } from '../src/install-config.js'
import { installFixture } from './install-fixture.js'

const cli = fileURLToPath(new URL('../src/bin.ts', import.meta.url))
const loader = import.meta.resolve('tsx')
const home = mkdtempSync(join(tmpdir(), 'positronic-help-'))
const tools = join(home, 'bin')
const instance = join(home, 'instance')
const env = {
  HOME: home, TMPDIR: home, XDG_RUNTIME_DIR: join(home, 'runtime'), XDG_STATE_HOME: join(home, 'state'), XDG_CONFIG_HOME: join(home, 'config'),
  XDG_CACHE_HOME: join(home, 'cache'), XDG_DATA_HOME: join(home, 'data'),
  PATH: tools + ':' + process.env['PATH'], COLUMNS: '80', LINES: '24', GIT_CONFIG_NOSYSTEM: '1',
}
mkdirSync(tools)
mkdirSync(env.XDG_RUNTIME_DIR)
for (const tool of ['herdr', 'gh', 'systemctl', 'launchctl']) {
  writeFileSync(join(tools, tool), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
}
writeFileSync(join(tools, 'positronic'), `#!/bin/sh\nexec '${process.execPath}' --import '${loader}' '${cli}' "$@"\n`, { mode: 0o755 })
afterAll(() => rmSync(home, { recursive: true, force: true }))

const invoke = (...args: string[]) => spawnSync(join(tools, 'positronic'), args, {
  cwd: home, env, encoding: 'utf8', timeout: 10_000,
})

// Inventory the first-word comparisons in the dispatch, independent of the help table.
const dispatch = readFileSync(cli, 'utf8').split('\n').filter(line => /\b(?:else )?if \(/.test(line)).join('\n')
const names = new Set<string>(['help', 'answer', ...CONTROL_VERBS])
for (const [, name] of dispatch.matchAll(/(?:args\[0\]|\bword) === '([\w-]+)'/g)) names.add(name!)
for (const [, list] of dispatch.matchAll(/\[('[\w-', ]+')\]\.includes\((?:args\[0\]|word)/g)) {
  for (const [, name] of list!.matchAll(/'([\w-]+)'/g)) names.add(name!)
}

it('shows the same overview with no arguments, help, or --help', () => {
  const bare = invoke()
  expect(bare.status, bare.stderr).toBe(0)
  for (const args of [['help'], ['--help'], ['-h']]) {
    const result = invoke(...args)
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toBe(bare.stdout)
  }
  for (const section of ['Start here', 'During a run', 'After a run', 'Setup']) expect(bare.stdout).toContain(section)
  const lines = bare.stdout.trimEnd().split('\n')
  expect(lines.length).toBeLessThanOrEqual(24)
  expect(lines.every(line => line.length <= 80)).toBe(true)
})

it('gives every dispatched command an overview entry', () => {
  const { stdout } = invoke('--help')
  const cells = stdout.split('\n').flatMap(line => [line.slice(0, 40), line.slice(40)])
  const listed = cells.flatMap(cell => /^  ([\w-]+) +\S/.exec(cell)?.[1] ?? [])
  expect([...listed].sort()).toEqual([...names].sort())
})

it('prints command-specific help and uses the same usage for parser errors', () => {
  for (const name of ['status', 'queue', 'recap']) {
    const detail = invoke(name, '--help')
    expect(detail.status, detail.stderr).toBe(0)
    expect(detail.stdout).toBe(invoke('help', name).stdout)
    expect(detail.stdout).toContain(`usage: positronic ${name}`)
    expect(detail.stdout).toContain('Example:')
    expect(detail.stdout).not.toContain('Start here')
  }
  const usage = invoke('status', '--help').stdout.split('\n').find(line => line.startsWith('usage:'))
  expect(invoke('status').status).toBe(2)
  expect(invoke('status').stderr).toContain(usage!)
})

it('suggests the nearest command and still exits 2 for a typo', () => {
  for (const args of [['staus'], ['help', 'staus']]) {
    const result = invoke(...args)
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('Did you mean positronic status?')
    expect(result.stderr).toContain('positronic help')
  }
})

it('prints the invoked program when a repair needs to initialize a folder', () => {
  const result = spawnSync(process.execPath, ['--import', loader, cli, 'budgets', '--folder', instance], {
    cwd: home, env: { ...env, PATH: '/usr/bin:/bin' }, encoding: 'utf8', timeout: 10_000,
  })
  expect(result.status).toBe(1)
  const repair = result.stderr.split('fix: run ')[1]?.trim()
  expect(repair).toBe(`'${process.execPath}' '--import' '${loader}' '${cli}' init`)
  const help = spawnSync('sh', ['-c', `${repair} --help`], { cwd: home, env: { ...env, PATH: '/usr/bin:/bin' }, encoding: 'utf8', timeout: 10_000 })
  expect(help.status, help.stderr).toBe(0)
  expect(help.stdout).toContain('usage: positronic init')
})

it('runs every example through the CLI in a scratch instance', async () => {
  const fixture = await installFixture()
  try {
    const packaged = join(fixture.pkg, 'bin/positronic.mjs')
    await build({ entryPoints: [cli], outfile: packaged, bundle: true, platform: 'node', format: 'esm', target: 'node24' })
    await build({
      entryPoints: [fileURLToPath(new URL('../../../packages/runtime/src/index.ts', import.meta.url))],
      outfile: join(fixture.pkg, 'engine/runtime.mjs'), bundle: true, platform: 'node', format: 'esm', target: 'node24',
    })
    writeFileSync(packaged, readFileSync(packaged, 'utf8').replace(/^#![^\n]*/, '#!/usr/bin/env node'))
    chmodSync(packaged, 0o755)

    const write = (path: string, content: string) => writeFileSync(join(home, path), content)
    const stub = (name: string, script: string) => writeFileSync(join(tools, name), '#!/bin/sh\n' + script, { mode: 0o755 })
    stub('positronic', `exec '${process.execPath}' '${packaged}' "$@"\n`)
    stub('codex', 'echo codex-fixture\n')
    stub('memex', 'echo "[]"\n')
    stub('systemctl', 'case "$2" in is-active) exit 3;; is-enabled) exit 1;; esac\n')
    stub('launchctl', 'case "$1" in print) exit 113;; esac\n')
    stub('gh', `case "$2" in
      list) echo '[]';;
      create) echo 'Opened draft';;
      *) exit 1;;
    esac
`)
    stub('herdr', `case " $* " in
      *" workspace create "*) echo '{"result":{"root_pane":{"pane_id":"pane-1"},"workspace":{"workspace_id":"workspace-1"}}}';;
      *" agent list "*) printf '{"result":{"agents":[{"name":"example","agent":"codex","cwd":"%s/instance","pane_id":"pane-1","agent_status":"idle","interactive_ready":true},{"name":"example-runner","agent":"claude","cwd":"%s/instance","pane_id":"pane-2","agent_status":"idle"}]}}\\n' "$HOME" "$HOME";;
      *" workspace list "*) echo '{"result":{"workspaces":[]}}';;
      *" pane list "*) echo '{"result":{"panes":[{"pane_id":"pane-1"}]}}';;
      *" agent read "*) printf '\\033[0m› \\033[2mAsk about the guide\\033[0m\\n';;
      *" pane read "*) printf '• Ready\\n› Ask Codex to do anything\\n';;
      *" agent get "*)
        for agent do :; done
        case "$agent" in
          peer*) folder=peer;; *) folder=instance;;
        esac
        case "$agent" in
          *-runner) harness=claude;; *) harness=codex;;
        esac
        printf '{"result":{"agent":{"name":"%s","agent":"%s","cwd":"%s/%s","interactive_ready":true,"agent_status":"idle","pane_id":"pane-1"}}}\\n' "$agent" "$harness" "$HOME" "$folder";;
      *) echo '{}';;
    esac
`)
    const git = (...args: string[]) => execFileSync('git', args, { cwd: home, env, timeout: 5000 })
    git('config', '--global', 'user.name', 'Fixture')
    git('config', '--global', 'user.email', 'fixture@example.invalid')

    const runLine = (example: string, input?: string, overrides?: Record<string, string>) => {
      const result = spawnSync('sh', ['-c', example], { cwd: home, env: { ...env, ...overrides }, input, encoding: 'utf8', timeout: 15_000 })
      return { code: result.status, diagnostic: `${example}\n${result.error ?? ''}${result.stdout}${result.stderr}` }
    }
    const mustRun = (line: string, input?: string) => {
      const { code, diagnostic } = runLine(line, input)
      expect(code, diagnostic).toBe(0)
    }
    const installInput = (name: string, folder: string) => [name, folder, 'codex', '', '', ''].join('\n')
    for (const [name, folder] of [['example', instance], ['peer', join(home, 'peer')]] as const) {
      mustRun('positronic init', installInput(name, folder))
    }
    const config = await readConfig(instance)
    await writeConfig({ ...config, recall: true, lanes: [{ name: 'night', at: '00:00', until: '06:00', on: false }] })
    mustRun('positronic capabilities --folder ./instance')

    const registry = repository('instanceList')
    const path = join(env.XDG_STATE_HOME, 'positronic/machine/instances.json')
    const list = (await registry.read(path))!
    await registry.write(path, { instances: list.instances.map(entry => ({
      ...entry, asks: { from: [entry.name === 'peer' ? 'example' : 'peer'] },
    })) })

    const state = join(env.XDG_STATE_HOME, 'positronic/example')
    mkdirSync(join(state, 'recaps'), { recursive: true })
    writeFileSync(join(state, 'recaps/example-run.md'), '# Example run\n')
    for (const run of ['example-run', 'crashed-run']) {
      const log = await FileEventLog.open(absPath(state), runId(run))
      try {
        await log.append({
          kind: 'run.claimed', at: instant(Date.now()), runId: runId(run), lane: laneId('night'),
          title: 'Example run', origin: { kind: 'schedule' }, causedBy: null,
        })
      } finally {
        await log.close()
      }
    }
    write('answer.json', JSON.stringify({ kind: 'recovery', runId: 'example-run', promptId: 'example-prompt', answers: 'Continue', outcome: { kind: 'recovered', commands: [] } }))
    write('findings.json', JSON.stringify([{
      claim: 'The guide omits the setup step', evidence: ['The guide starts at configuration'],
      confidence: 'high', check: null,
    }]))
    write('brief.md', '# Guide\n\n## Goal\nDocument setup.\n\n## Intended result\nThe guide lists the setup steps.\n\n## Check\n```sh\ntest -s guide.md\n```\n')
    write('observations.jsonl', JSON.stringify({ toolCalls: 1, actions: [], errors: [], commits: [], diff: [], outputs: [] }) + '\n')
    write('guide.md', '# Guide\n')
    write('pr.md', 'Update the guide.\n')
    git('init', '-qb', 'example')
    git('add', 'guide.md')
    git('commit', '-qm', 'Start guide')
    write('guide.md', '# Updated guide\n')
    git('clone', '-q', '.', 'project')
    git('init', '-q', '--bare', 'remote.git')
    git('remote', 'add', 'origin', 'https://github.com/example/project.git')
    const localPush = {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `url.file://${join(home, 'remote.git')}.insteadOf`,
      GIT_CONFIG_VALUE_0: 'https://github.com/example/project.git',
    }

    for (const name of names) {
      const page = invoke('help', name)
      expect(page.status, page.stderr).toBe(0)
      expect(invoke(name, '--help').stdout).toBe(page.stdout)
      expect(page.stdout.split('\n').every(line => line.length <= 80), page.stdout).toBe(true)
      const example = /^  (positronic .+)$/m.exec(page.stdout.split('Example:\n')[1] ?? '')?.[1]
      expect(example, name).toBeDefined()
      if (name === 'reply') mustRun("positronic ask --folder ./peer --to example --id example-ask --message 'Is the guide ready?'")
      const input = name === 'init' ? installInput('preview', join(home, 'preview')) : undefined
      const { code, diagnostic } = runLine(example!, input, name === 'push' ? localPush : undefined)
      expect.soft(code, diagnostic).toBe(0)
    }
  } finally {
    await fixture.close()
  }
}, 120_000)
