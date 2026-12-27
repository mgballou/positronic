import { mkdtemp, mkdir, readdir, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'

import { command } from '../src/command.js'
import { nextStep, rootVariables, shellQuote, startChat, startRecipe } from '../src/chat.js'
import { CONTROL_VERBS } from '@positronic/records'
import { REFUSED, USAGE, WRITTEN, run } from '../src/control.js'
import { questions } from '../src/install-config.js'

const temporary = async (): Promise<string> => mkdtemp(join(tmpdir(), 'positronic-chat-control-depth-'))

test('chat command strings quote apostrophes and preserve paths with spaces', async () => {
  const root = await temporary()
  try {
    const answers = ['nova', join(root, "worker's folder"), 'cursor', '', '']
    const config = await questions(async () => answers.shift()!, root)
    config.runtime = join(root, "release's binary")
    expect(shellQuote("worker's lane")).toBe("'worker'\\''s lane'")
    expect(startRecipe(config)).toBe(`'${join(root, "release'\\''s binary")}' start --folder '${join(root, "worker'\\''s folder")}'`)
    expect(nextStep(config)).toBe(`Chat nova uses cursor with claude-opus-5-6 at high; run pane uses Claude claude-opus-5-6 at high. Attach: herdr session attach 'nova'\nRestart: ${startRecipe(config)}\n`)
    // A Codex chat cannot start on the run pane's Claude model, so it starts on its own default.
    const codex = { ...config, chat: { harness: 'codex' as const } }
    expect(nextStep(codex)).toBe(`Chat nova uses codex with its default model at high; run pane uses Claude claude-opus-5-6 at high. Attach: herdr session attach 'nova'\nRestart: ${startRecipe(config)}\n`)
    expect(rootVariables).toEqual({
      claude: 'CLAUDE_CONFIG_DIR', cursor: 'CURSOR_CONFIG_DIR', copilot: 'COPILOT_HOME',
      codex: 'CODEX_HOME', pi: 'PI_CODING_AGENT_DIR', opencode: 'OPENCODE_CONFIG_DIR',
    })
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('startChat reuses a ready agent in the same real folder without booting or creating', async () => {
  const root = await temporary()
  try {
    const answers = ['nova', join(root, 'instance'), 'codex', '', '']
    const config = await questions(async () => answers.shift()!, root)
    await mkdir(config.folder)
    const calls: string[][] = []
    await startChat(config, (_program, args) => {
      calls.push(args)
      if (args.at(-1) === 'list' && args.includes('agent')) {
        return JSON.stringify({ result: { agents: [{ name: 'nova', agent: 'codex', cwd: config.folder, interactive_ready: true }] } })
      }
      return '{"result":{}}'
    }, async () => { throw new Error('must not boot an existing session') })
    expect(calls).toEqual([['--session', 'nova', 'workspace', 'list'], ['--session', 'nova', 'agent', 'list']])
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('startChat accepts a working agent that is not interactively ready', async () => {
  const root = await temporary()
  try {
    const answers = ['nova', join(root, 'instance'), 'pi', '', '']
    const config = await questions(async () => answers.shift()!, root)
    await mkdir(config.folder)
    await startChat(config, (_program, args) => args.includes('agent')
      ? JSON.stringify({ result: { agents: [{ name: 'nova', agent: 'pi', cwd: config.folder, interactive_ready: false, agent_status: 'working' }] } })
      : '{}', async () => { throw new Error('must not boot an existing session') })
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('startChat reports a blocked existing agent with the recovery instruction', async () => {
  const root = await temporary()
  try {
    const answers = ['nova', join(root, 'instance'), 'pi', '', '']
    const config = await questions(async () => answers.shift()!, root)
    await mkdir(config.folder)
    await expect(startChat(config, (_program, args) => args.includes('agent')
      ? JSON.stringify({ result: { agents: [{ name: 'nova', agent: 'pi', cwd: config.folder, interactive_ready: false, agent_status: 'stopped' }] } })
      : '{}', async () => { throw new Error('must not boot an existing session') }))
      .rejects.toThrow('Existing chat is blocked; fix: accept its trust/login step, then restart')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('startChat refuses an existing agent with no working directory', async () => {
  const root = await temporary()
  try {
    const answers = ['nova', join(root, 'instance'), 'codex', '', '']
    const config = await questions(async () => answers.shift()!, root)
    await expect(startChat(config, (_program, args) => args.includes('agent')
      ? '{"result":{"agents":[{"name":"nova","agent":"codex","interactive_ready":true}]}}'
      : '{}', async () => { throw new Error('must not boot an existing session') }))
      .rejects.toThrow('Existing chat has a different harness or folder; fix: stop that chat before restarting this instance')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('startChat retries a missing session twenty times and reports the attach command', async () => {
  const root = await temporary()
  try {
    const answers = ['nova', join(root, 'instance'), 'copilot', '', '']
    const config = await questions(async () => answers.shift()!, root)
    let attempts = 0
    await expect(startChat(config, () => { attempts++; throw new Error('not ready') }, async () => {}))
      .rejects.toThrow("Herdr session nova did not answer; fix: herdr session attach 'nova'")
    expect(attempts).toBe(21)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('startChat refuses a new workspace when Herdr returns no pane', async () => {
  const root = await temporary()
  try {
    const answers = ['nova', join(root, 'instance'), 'opencode', '', '']
    const config = await questions(async () => answers.shift()!, root)
    await expect(startChat(config, (_program, args) => args.includes('create') ? '{"result":{}}' : '{}', async () => {}))
      .rejects.toThrow('Herdr did not return a chat pane; fix: update herdr and run positronic start')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('control help takes precedence and returns the full usage result', async () => {
  const result = await run(['--help', 'nonsense'], {}, () => 42)
  expect(result).toEqual({ code: WRITTEN, stdout: `${[
    'usage: positronic <verb> --run <run id> [--instance <name>] [--session <id> | --via chat|cli]',
    '       positronic override-week --run <run id> [--pct <n>] [--instance <name>]',
    '       positronic override-week --lane <lane> [--for <YYYY-MM-DD>] [--pct <n>] [--instance <name>]',
    '       positronic restore-week-cap --lane <lane> [--for <YYYY-MM-DD>] [--instance <name>]',
    '       positronic answer --file <answer.json> [--instance <name>]', '',
    `verbs: ${CONTROL_VERBS.join(', ')}`,
    'The instance comes from --instance, or else POSITRONIC_INSTANCE.',
    '--pct holds the week to that line instead of lifting the cap in full.',
    "--lane arms the lane's next run, or with --for the run for that night;",
    'a run already holding the lane gets the control file instead.',
  ].join('\n')}\n`, stderr: '' })
})

test('control distinguishes a missing instance from an empty instance and emits usage shape', async () => {
  const missing = await run(['stop', '--run', 'r'], { XDG_STATE_HOME: '/tmp/not-used' })
  const empty = await run(['stop', '--run', 'r', '--instance', ''], { XDG_STATE_HOME: '/tmp/not-used' })
  expect(missing).toMatchObject({ code: USAGE, stdout: '', stderr: expect.stringContaining('name the instance with --instance or POSITRONIC_INSTANCE\nusage:') })
  expect(empty).toMatchObject({ code: USAGE, stdout: '', stderr: expect.stringContaining('is not a plain instance name\nusage:') })
})

test('control rejects a run id at the schema boundary without leaving a file', async () => {
  const state = await temporary()
  try {
    const result = await run(['stop', '--run', ''], { XDG_STATE_HOME: state, POSITRONIC_INSTANCE: 'safe' }, () => 7)
    expect(result).toEqual({ code: REFUSED, stdout: '', stderr: expect.stringMatching(/record refused before writing/) })
    expect(await readdir(join(state, 'positronic', 'safe', 'control'))).toEqual([])
  } finally { await rm(state, { recursive: true, force: true }) }
})

test('control reports existing files and unexpected repository write errors as refused results', async () => {
  const state = await temporary()
  let behavior: 'occupied' | 'failure' = 'occupied'
  try {
    vi.resetModules()
    vi.doMock('@positronic/runtime', async importOriginal => {
      const original = await importOriginal<typeof import('@positronic/runtime')>()
      return {
        ...original,
        repository: () => ({
          read: async () => null,
          write: async () => {},
          create: async () => {
            if (behavior === 'failure') throw new Error('disk offline')
            return false
          },
        }),
      }
    })
    const isolated = await import('../src/control.js')
    const env = { XDG_STATE_HOME: state, POSITRONIC_INSTANCE: 'safe' }
    const occupied = await isolated.run(['stop', '--run', 'r'], env, () => 1)
    expect(occupied).toMatchObject({ code: REFUSED, stdout: '', stderr: expect.stringMatching(/a file is already there\n$/) })
    behavior = 'failure'
    const failed = await isolated.run(['stop', '--run', 'r'], env, () => 2)
    expect(failed).toMatchObject({ code: REFUSED, stdout: '', stderr: expect.stringMatching(/not written: disk offline\n$/) })
  } finally {
    vi.doUnmock('@positronic/runtime')
    vi.resetModules()
    await rm(state, { recursive: true, force: true })
  }
})

test('command returns stdout and preserves executable error details', () => {
  expect(command(process.execPath, ['-e', 'process.stdout.write("answer")'])).toBe('answer')
  try {
    command(process.execPath, ['-e', 'process.stderr.write("denied"); process.exit(7)'])
    expect.fail('command should surface a non-zero exit')
  } catch (thrown) {
    expect(thrown).toMatchObject({ status: 7, stderr: expect.stringContaining('denied') })
  }
})

test('command applies the requested cwd and environment to the child', async () => {
  const root = await temporary()
  try {
    const result = command(process.execPath, ['-e', 'process.stdout.write(`${process.cwd()}|${process.env.DEPTH_TEST}`)'], root, { DEPTH_TEST: 'isolated' })
    expect(result).toBe(`${await realpath(root)}|isolated`)
  } finally { await rm(root, { recursive: true, force: true }) }
})
