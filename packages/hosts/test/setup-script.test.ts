import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const SCRIPT = resolve(import.meta.dirname, '../../../scripts/host-setup-macos.sh')
let root: string
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'positronic-host-setup-')) })
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

/** Run the script with a scratch HOME and a PATH that holds only the named stubs and `mkdir`. */
async function run(tools: readonly string[], ...args: string[]) {
  const bin = join(root, 'bin')
  await mkdir(bin, { recursive: true })
  await mkdir(join(root, 'home'), { recursive: true })
  for (const tool of tools) {
    await writeFile(join(bin, tool), '#!/bin/sh\nexit 0\n')
    await chmod(join(bin, tool), 0o755)
  }
  await writeFile(join(bin, 'mkdir'), '#!/bin/sh\nPATH=/bin:/usr/bin exec mkdir "$@"\n')
  await chmod(join(bin, 'mkdir'), 0o755)
  try {
    return { code: 0, out: execFileSync('/bin/sh', [SCRIPT, ...args], { env: { PATH: bin, HOME: join(root, 'home') }, encoding: 'utf8', stdio: 'pipe' }) }
  } catch (error) {
    const failed = error as { status: number; stdout: string; stderr: string }
    return { code: failed.status, out: `${failed.stdout}${failed.stderr}` }
  }
}

const folders = () => [join(root, 'work'), join(root, 'agent/claude'), join(root, 'agent/codex')]

describe('macOS host setup script', () => {
  it('creates only the named folders and lists the sign-ins a person owes', async () => {
    const result = await run(['git', 'node', 'herdr', 'claude', 'codex'], ...folders())
    expect(result.code).toBe(1)
    expect(result.out).toContain('pane control: herdr')
    expect(result.out).toContain('missing: Claude sign-in')
    expect(result.out).toContain('2 missing')
    expect((await readdir(root)).sort()).toEqual(['agent', 'bin', 'home', 'work'])
    expect(await readdir(join(root, 'home'))).toEqual([])
  })

  it('says ready once both folders hold a sign-in', async () => {
    const [, claude, codex] = folders() as [string, string, string]
    await mkdir(claude, { recursive: true })
    await mkdir(codex, { recursive: true })
    await writeFile(join(claude, '.claude.json'), '{}')
    await writeFile(join(codex, 'auth.json'), '{}')
    expect(await run(['git', 'node', 'tmux', 'claude', 'codex'], ...folders())).toMatchObject({ code: 0, out: expect.stringContaining('ready\n') })
  })

  it.each(['.claude', '.codex'])('refuses a directory symlink into %s', async (name) => {
    const home = join(root, 'home')
    const defaultFolder = join(home, name)
    const alias = join(root, 'alias')
    await mkdir(defaultFolder, { recursive: true })
    await symlink(defaultFolder, alias)
    const [work, claude, codex] = folders() as [string, string, string]
    const args = name === '.claude' ? [work, alias + '/agent', codex] : [work, claude, alias + '/agent']
    expect(await run([], ...args)).toMatchObject({ code: 2, out: expect.stringContaining('default') })
    expect(await readdir(defaultFolder)).toEqual([])
    expect(await readdir(root)).not.toContain('work')
  })

  it.each([
    ['the default Claude folder', (home: string) => ['/tmp/w', `${home}/.claude`, '/tmp/x']],
    ['the default Codex home', (home: string) => ['/tmp/w', '/tmp/c', `${home}/.codex`]],
    ['an alias for the default Claude folder', (home: string) => [`${home}/work`, `${home}/./.claude`, `${home}/codex-agent`]],
    ['an alias for the default Codex home', (home: string) => [`${home}/work`, `${home}/claude-agent`, `${home}//.codex`]],
    ['a relative path', () => ['work', '/tmp/c', '/tmp/x']],
    ['a path that climbs', () => ['/tmp/a/../w', '/tmp/c', '/tmp/x']],
  ])('refuses %s and creates nothing', async (_name, args) => {
    const result = await run([], ...args(join(root, 'home')))
    expect(result.code).toBe(2)
    expect(await readdir(join(root, 'home'))).toEqual([])
  })
})
