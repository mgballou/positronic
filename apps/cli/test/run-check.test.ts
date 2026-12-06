import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { RECORDED_SCREENS, type ScreenFixture } from '@positronic/deciding'
import { questions, writeConfig, type InstallConfig } from '../src/install-config.js'
import { adapterName, runCheck, runCheckCommand, screensFromDirectory } from '../src/run-check.js'

let root: string
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'positronic-run-check-')) })
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

const screen = (harness: string, needle: string): ScreenFixture => {
  const found = RECORDED_SCREENS.find(fixture => fixture.harness === harness && fixture.text.includes(needle))
  if (!found) throw new Error(`no recorded ${harness} screen holds ${needle}`)
  return found
}
/** The recorded fresh-pane screens: Claude Code's and Codex's own, from assistant-core's tests. */
const CLEAN = { 'claude-code': screen('claude-code', 'Done. What changed:'), codex: screen('codex', '• Done reading the brief') }

const REPLAY_ONLY = 'replay only: no harness was started, so no line above checks live setup or admits a night'

const configFor = async (chat: string, tasks: string): Promise<InstallConfig> => {
  const answers = ['nova', join(root, 'instance'), chat, tasks, '']
  return questions(async () => answers.shift()!, root)
}
const screensDirectory = async (files: Record<string, string>): Promise<string> => {
  const directory = join(root, 'screens')
  await mkdir(directory, { recursive: true })
  for (const [name, text] of Object.entries(files)) await writeFile(join(directory, `${name}.txt`), text)
  return directory
}

describe('run --check reads each configured adapter and prints one line each', () => {
  test('a clean fixture for each configured harness is one green line each, marked a replay, and exits 0', async () => {
    const config = await configFor('claude', 'codex')
    const directory = await screensDirectory({ 'claude-code': CLEAN['claude-code'].text, codex: CLEAN.codex.text })
    const result = await runCheck(config, screensFromDirectory(directory))
    expect(result).toEqual({
      code: 0,
      stdout: [
        `green claude-code: ready, no dialog (recorded screen ${join(directory, 'claude-code.txt')}; live setup not checked)`,
        `green codex: ready, no dialog (recorded screen ${join(directory, 'codex.txt')}; live setup not checked)`,
        REPLAY_ONLY,
        '',
      ].join('\n'),
      stderr: '',
    })
  })

  test('a dialog fixture prints the step to take and exits non-zero', async () => {
    const config = await configFor('claude', 'codex')
    const modelSwitch = screen('codex', 'Keep current model')
    const directory = await screensDirectory({ 'claude-code': CLEAN['claude-code'].text, codex: modelSwitch.text })
    const result = await runCheck(config, screensFromDirectory(directory))
    const lines = result.stdout.trimEnd().split('\n')
    expect(result.code).toBe(1)
    expect(lines).toHaveLength(3)
    expect(lines[0]).toMatch(/^green claude-code: ready, no dialog \(recorded screen .*; live setup not checked\)$/)
    expect(lines[1]).toMatch(/^red codex: dialog: codex\/model-switch \(recorded screen .*codex\.txt\); step: answer the dialog by hand/)
    expect(lines[2]).toBe(REPLAY_ONLY)
  })

  test('a trust prompt names the folder its screen shows, not the instance folder', async () => {
    const config = await configFor('claude', '')
    const trust = screen('claude-code', 'Do you trust the files in this folder?')
    const result = await runCheck(config, screensFromDirectory(await screensDirectory({ 'claude-code': trust.text })))
    expect(result.code).toBe(1)
    expect(result.stdout).toContain('accept the folder-trust prompt by hand ("Do you trust the files in this folder? /Users/x/projects/example")')
    expect(result.stdout).not.toContain(config.folder)
  })

  test('a harness with no recorded screen is open, never green', async () => {
    const config = await configFor('claude', 'cursor,copilot,opencode,pi')
    const directory = await screensDirectory({
      'claude-code': CLEAN['claude-code'].text,
      cursor: '› Ask anything', copilot: '> ', opencode: '> ', pi: '> ',
    })
    const result = await runCheck(config, screensFromDirectory(directory))
    const lines = result.stdout.trimEnd().split('\n')
    expect(result.code).toBe(1)
    expect(lines).toHaveLength(6)
    expect(lines.filter(line => line.startsWith('green ')).map(line => line.split(' (')[0])).toEqual(['green claude-code: ready, no dialog'])
    for (const harness of ['cursor', 'copilot', 'opencode', 'pi']) expect(lines.some(line => line.startsWith(`red ${harness}: unknown:`))).toBe(true)
  })

  test('says on every green line that it replayed a recorded screen, never that live setup passed', async () => {
    const config = await configFor('codex', '')
    const directory = await screensDirectory({ codex: CLEAN.codex.text })
    const result = await runCheck(config, screensFromDirectory(directory))
    expect(result.stdout).toContain(`(recorded screen ${join(directory, 'codex.txt')}; live setup not checked)`)
    expect(result.stdout.trimEnd().split('\n').at(-1)).toBe(REPLAY_ONLY)
  })

  test('no screen read for a harness is open, and nothing is started to read one', async () => {
    const config = await configFor('codex', '')
    const asked: string[] = []
    const result = await runCheck(config, async harness => { asked.push(harness); return null })
    expect(asked).toEqual(['codex'])
    expect(result.code).toBe(1)
    expect(result.stdout).toBe('red codex: no screen was read; step: capture its pane screen and pass it with --screens; a live start waits for the daemon\n')
  })

  test('names a harness once whether chat and tasks both use it', async () => {
    const config = await configFor('codex', 'codex,claude')
    const result = await runCheck(config, async () => null)
    expect(result.stdout.trimEnd().split('\n').map(line => line.split(':')[0])).toEqual(['red codex', 'red claude-code'])
    expect(adapterName('claude')).toBe('claude-code')
  })
})

describe('positronic run --check on a folder', () => {
  test('reads the config and the screens directory, and exits as the lines say', async () => {
    const config = await configFor('claude', 'codex')
    await mkdir(config.folder, { recursive: true })
    await writeConfig(config)
    const directory = await screensDirectory({ 'claude-code': CLEAN['claude-code'].text, codex: CLEAN.codex.text })
    expect(await runCheckCommand(['--check', '--folder', config.folder, '--screens', directory])).toMatchObject({ code: 0 })
    expect(await runCheckCommand(['--check', '--folder', config.folder])).toMatchObject({ code: 1 })
  })

  test('refuses a command line without --check or --folder', async () => {
    expect(await runCheckCommand(['--folder', root])).toMatchObject({ code: 1, stderr: expect.stringContaining('usage: positronic run --check') })
    expect(await runCheckCommand(['--check'])).toMatchObject({ code: 1, stderr: expect.stringContaining('usage: positronic run --check') })
  })
})
