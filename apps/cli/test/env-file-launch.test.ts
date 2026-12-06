/**
 * **A pane sources a task agent's `envFile` and `settings` before the agent starts**
 *. The tests build the real launch against a scripted
 * herdr and a real file system. A secret in a file reaches no herdr argument, and a
 * missing or unreadable file refuses the start before any workspace exists.
 */
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { beforeEach, describe, expect, it } from 'vitest'

import { herdrTaskRuntime } from '../src/herdr-task.js'
import { questions } from '../src/install-config.js'

const SECRET = 'sk-never-in-an-argument-4f1c'
let dir = ''
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'env-file-launch-')) })

const scripted = async (output: (args: string[]) => string = () => '{}') => {
  const answers = ['nova', '/tmp/nova', 'claude', '', '']
  const config = await questions(async () => answers.shift()!, '/tmp/home')
  const calls: string[][] = []
  const runtime = herdrTaskRuntime(config, (_program, args) => {
    calls.push(args)
    if (args.includes('create')) return JSON.stringify({ result: { workspace_id: 'workspace-1', root_pane: { pane_id: 'pane-1' } } })
    return output(args)
  })
  return { runtime, calls }
}
const launchOf = (sourceFiles: readonly string[], cwd = dir) => ({
  name: 'task-1', attempt: 1, harness: 'claude-code' as const, command: 'claude', args: ['--model', 'relay-5.3'],
  env: {}, cwd, sourceFiles,
})
const write = (name: string, body: string): string => {
  const path = join(dir, name)
  writeFileSync(path, body)
  return path
}
const refusalOf = async (launched: Promise<unknown>): Promise<Error & { screen?: unknown }> => {
  try { await launched } catch (error) { return error as Error & { screen?: unknown } }
  throw new Error('the launch was expected to refuse')
}
const verb = (args: string[]): string => args.slice(2, 4).join(' ')

describe('sourcing before the agent starts', () => {
  it('sources the env file, then the settings file, in the pane before `agent start`', async () => {
    const env = write('gateway.env', `export ANTHROPIC_AUTH_TOKEN=${SECRET}\n`)
    const settings = write('status.env', 'export STATUSLINE=acct\n')
    const { runtime, calls } = await scripted()
    await runtime.launch(launchOf([env, settings]))

    const verbs = calls.map(verb)
    const runs = calls.filter((args) => args.includes('run'))
    expect(runs).toHaveLength(2)
    expect(runs[0]!.join(' ')).toContain(`'${env}'`)
    expect(runs[1]!.join(' ')).toContain(`'${settings}'`)
    expect(runs[0]).toContain('pane-1')
    expect(verbs.indexOf('workspace create')).toBeLessThan(verbs.indexOf('pane run'))
    expect(verbs.lastIndexOf('pane run')).toBeLessThan(verbs.indexOf('agent start'))
  })

  it('waits for each source to finish before the agent starts', async () => {
    const env = write('gateway.env', 'export A=1\n')
    const { runtime, calls } = await scripted()
    await runtime.launch(launchOf([env]))
    const verbs = calls.map(verb)
    expect(verbs.indexOf('pane run')).toBeLessThan(verbs.indexOf('pane wait-output'))
    expect(verbs.indexOf('pane wait-output')).toBeLessThan(verbs.indexOf('agent start'))
  })

  it('sends the path and never the file contents to herdr', async () => {
    const env = write('gateway.env', `export ANTHROPIC_AUTH_TOKEN=${SECRET}\n`)
    const { runtime, calls } = await scripted()
    await runtime.launch(launchOf([env]))
    expect(JSON.stringify(calls)).not.toContain(SECRET)
    expect(JSON.stringify(calls)).toContain(env)
  })

  it('quotes a path with a space and a single quote as one shell word', async () => {
    mkdirSync(join(dir, "it's here"))
    const env = write("it's here/a b.env", 'export A=1\n')
    const { runtime, calls } = await scripted()
    await runtime.launch(launchOf([env]))
    const run = calls.find((args) => args.includes('run'))!
    expect(run.join(' ')).toContain(`'${env.replaceAll("'", `'\\''`)}'`)
  })

  it('resolves a relative path against the task cwd', async () => {
    write('rel.env', 'export A=1\n')
    const { runtime, calls } = await scripted()
    await runtime.launch(launchOf(['rel.env']))
    expect(calls.find((args) => args.includes('run'))!.join(' ')).toContain(`'${join(dir, 'rel.env')}'`)
  })

  it('starts as before when no file is named', async () => {
    const { runtime, calls } = await scripted()
    await runtime.launch(launchOf([]))
    expect(calls.map(verb)).not.toContain('pane run')
    expect(calls.map(verb)).toContain('agent start')
  })
})

describe('refusing the start', () => {
  it('refuses a missing file, names it, and creates no workspace', async () => {
    const missing = join(dir, 'absent.env')
    const { runtime, calls } = await scripted()
    await expect(runtime.launch(launchOf([missing]))).rejects.toThrow(missing)
    expect(calls).toEqual([])
  })

  it('refuses a directory the same way', async () => {
    const { runtime, calls } = await scripted()
    await expect(runtime.launch(launchOf([dir]))).rejects.toThrow(dir)
    expect(calls).toEqual([])
  })

  it.skipIf(process.getuid?.() === 0)('refuses an unreadable file (mode 000) before any workspace', async () => {
    const env = write('locked.env', `export T=${SECRET}\n`)
    chmodSync(env, 0o000)
    const { runtime, calls } = await scripted()
    const refusal = await refusalOf(runtime.launch(launchOf([env])))
    expect(refusal.message).toContain(env)
    expect(refusal.message).not.toContain(SECRET)
    expect(calls).toEqual([])
  })

  it('refuses when the second file is the bad one, before the first is sourced', async () => {
    const env = write('gateway.env', 'export A=1\n')
    const { runtime, calls } = await scripted()
    await expect(runtime.launch(launchOf([env, join(dir, 'gone.json')]))).rejects.toThrow('gone.json')
    expect(calls).toEqual([])
  })

  it('refuses and closes the workspace when the pane never finishes sourcing, without reading its screen', async () => {
    const env = write('bad.env', `export T=${SECRET}\nnot a command\n`)
    const { runtime, calls } = await scripted((args) => {
      if (args.includes('wait-output')) throw new Error('timed out waiting for output')
      if (args.includes('read')) return JSON.stringify({ result: { text: `line 2: ${SECRET}: command not found` } })
      return '{}'
    })
    const refusal = await refusalOf(runtime.launch(launchOf([env])))
    expect(refusal.message).toContain(env)
    expect(JSON.stringify(refusal.message)).not.toContain(SECRET)
    expect(refusal.screen ?? null).toBeNull()
    expect(calls.map(verb)).not.toContain('agent start')
    expect(calls.map(verb)).not.toContain('pane read')
    expect(calls.map(verb)).toContain('workspace close')
  })
})
