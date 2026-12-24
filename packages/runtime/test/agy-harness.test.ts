import { mkdtemp, readFile, realpath, rm, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { recordAgyWorkspaceTrust } from '../src/agy-trust.js'

let root = ''
afterEach(async () => { if (root !== '') await rm(root, { recursive: true, force: true }); root = '' })

describe('agy workspace trust', () => {
  it('serializes exact workspace registration and preserves the saved mode and other settings', async () => {
    root = await mkdtemp(join(tmpdir(), 'positronic-agy-trust-'))
    const cwd = join(root, 'worktree')
    const home = join(root, 'home')
    const settings = join(home, '.gemini', 'antigravity-cli', 'settings.json')
    await mkdir(cwd, { recursive: true })
    await mkdir(join(home, '.gemini', 'antigravity-cli'), { recursive: true })
    await writeFile(settings, JSON.stringify({ other: true, trustedWorkspaces: [], agentMode: '' }))
    await Promise.all([recordAgyWorkspaceTrust(cwd, home), recordAgyWorkspaceTrust(cwd, home)])
    expect(JSON.parse(await readFile(settings, 'utf8'))).toEqual({
      other: true, trustedWorkspaces: [await realpath(cwd)], agentMode: '',
    })
  })

  it('defaults a new settings file to automatic mode', async () => {
    root = await mkdtemp(join(tmpdir(), 'positronic-agy-trust-'))
    const cwd = join(root, 'worktree')
    const home = join(root, 'home')
    const settings = join(home, '.gemini', 'antigravity-cli', 'settings.json')
    await mkdir(cwd, { recursive: true })
    await recordAgyWorkspaceTrust(cwd, home)
    expect(JSON.parse(await readFile(settings, 'utf8'))).toEqual({
      agentMode: 'auto', trustedWorkspaces: [await realpath(cwd)],
    })
  })
})
