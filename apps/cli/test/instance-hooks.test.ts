import { execFileSync, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { Command } from '../src/command.js'
import { installInstanceHooks, instanceHookProblems } from '../src/instance-hooks.js'

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

const policy = resolve('skeleton/.githooks/positronic-shell.ts')

it('refuses broad shell commands before they take another agent’s file', async () => {
  const root = await mkdtemp(join(tmpdir(), 'instance-hooks-'))
  roots.push(root)
  const folder = join(root, 'repo')
  await mkdir(folder)
  await mkdir(join(folder, 'nested'))
  await writeFile(join(folder, 'one.txt'), 'one')
  await writeFile(join(folder, 'two.txt'), 'two')
  const env = { ...process.env, HOME: root, XDG_CONFIG_HOME: join(root, 'config'), GIT_CONFIG_NOSYSTEM: '1' }
  const git = (args: string[]) => spawnSync('git', args, { cwd: folder, env, encoding: 'utf8' })
  expect(git(['init']).status).toBe(0)
  const check = (command: string) => spawnSync(process.execPath, [policy, 'codex'], {
    cwd: folder, env, encoding: 'utf8', input: JSON.stringify({ cwd: folder, tool_input: { command } }),
  })
  for (const command of ['git add -A', 'git add .', 'git add -u', 'git add --all', 'git add --update',
    'git add *.txt', 'git add "*.txt"', 'git add nested', 'git -C nested add ..', 'git commit -am test',
    'git commit --all -m test', 'git commit -m test', 'true && git add -A', 'bash -lc "git add -A"', 'git add -- :/']) {
    const result = check(command)
    expect(result.status, command + '\n' + result.stderr).toBe(2)
    expect(result.stderr).toContain('git add --')
  }
  expect(check('git add -- one.txt').status).toBe(0)
  expect(check('git add -- two.txt').status).toBe(0)
  expect(check('git commit -m "fix -a and git add ." -- one.txt').status).toBe(0)
  expect(check('printf "git add -A"').status).toBe(0)
  expect(git(['diff', '--cached', '--name-only']).stdout).toBe('')
  await writeFile(join(folder, 'nested', 'child.txt'), 'child')
  expect(check('git -C nested add -- child.txt').status).toBe(0)
  expect(git(['add', '--', 'nested/child.txt']).status).toBe(0)
  await rm(join(folder, 'nested'), { recursive: true })
  expect(check('git add -- nested').status).toBe(2)
  expect(check('git add -- nested/child.txt').status).toBe(0)
})

it('refuses attribution at the Git commit entry point', async () => {
  const root = await mkdtemp(join(tmpdir(), 'instance-hooks-'))
  roots.push(root)
  const env = { ...process.env, HOME: root, XDG_CONFIG_HOME: join(root, 'config'), GIT_CONFIG_NOSYSTEM: '1' }
  const git = (args: string[]) => spawnSync('git', args, { cwd: root, env, encoding: 'utf8' })
  expect(git(['init']).status).toBe(0)
  const hooks = resolve('skeleton/.githooks')
  const wrapper = join(root, '.git/hooks/commit-msg')
  await writeFile(wrapper, '#!/bin/sh\nexec node "' + hooks + '/positronic-attribution.ts" "$1"\n', { mode: 0o755 })
  const commit = (...args: string[]) => git(['-c', 'user.name=Fixture User', '-c', 'user.email=fixture@example.org',
    'commit', '--no-gpg-sign', '--allow-empty', ...args])
  for (const message of ['Co-Authored-By: Codex <noreply@openai.com>', 'Generated with Claude Code',
    'Claude-Session: example', 'Assisted-by: GitHub Copilot']) {
    const result = commit('-m', 'Example', '-m', message)
    expect(result.stderr).toContain('remove the attribution')
    expect(result.status).toBe(1)
  }
  expect(commit('-m', 'Document how Codex works', '-m', 'Co-authored-by: Fixture User <fixture@example.org>').status).toBe(0)
  expect(await readFile(join(root, '.git/COMMIT_EDITMSG'), 'utf8')).toContain('Document how Codex works')
})

it('arms an existing worktree twice, keeps custom hooks, and commits only the named file', async () => {
  const root = await mkdtemp(join(tmpdir(), 'instance-hooks-'))
  roots.push(root)
  const folder = join(root, 'instance with spaces')
  const previous = join(root, 'custom hooks')
  await mkdir(join(folder, '.claude'), { recursive: true })
  await mkdir(previous)
  const env = { ...process.env, HOME: root, XDG_CONFIG_HOME: join(root, 'config'), GIT_CONFIG_NOSYSTEM: '1' }
  const run: Command = (program, args, cwd) => execFileSync(program, args, { cwd, env, encoding: 'utf8' })
  const git = (...args: string[]) => run('git', args, folder)
  git('init', '--quiet')
  git('config', 'user.name', 'Fixture User')
  git('config', 'user.email', 'fixture@example.org')
  git('config', 'core.hooksPath', previous)
  git('commit', '--no-gpg-sign', '--allow-empty', '-m', 'Initial worktree')
  const sibling = join(root, 'sibling')
  git('worktree', 'add', '--detach', sibling)
  const existing = { matcher: 'Bash', hooks: [{ type: 'command', command: 'printf existing' }] }
  await writeFile(join(folder, '.claude/settings.json'), JSON.stringify({ hooks: { PreToolUse: [existing] } }))
  const old = '#!/bin/sh\nprintf "ran\\n" >> prior.log\n'
  await writeFile(join(previous, 'commit-msg'), old, { mode: 0o755 })
  await writeFile(join(previous, 'pre-commit'), old, { mode: 0o755 })
  const packaged = resolve('.')
  expect(await instanceHookProblems(folder, run)).toContain('the Git commit message guard is inactive')
  await installInstanceHooks(folder, packaged, run)
  await installInstanceHooks(folder, packaged, run)
  expect(await instanceHookProblems(folder, run)).toEqual([])
  const settings = JSON.parse(await readFile(join(folder, '.claude/settings.json'), 'utf8'))
  expect(settings.hooks.PreToolUse).toEqual([existing, expect.objectContaining({ matcher: 'Bash' })])
  expect(await readFile(join(previous, 'commit-msg'), 'utf8')).toBe(old)
  expect(await readFile(join(previous, 'pre-commit'), 'utf8')).toBe(old)

  await writeFile(join(folder, 'one.txt'), 'one')
  await writeFile(join(folder, 'two.txt'), 'two')
  git('add', '--', 'one.txt')
  git('add', '--', 'two.txt')
  expect(() => git('commit', '--no-gpg-sign', '-m', 'Example', '-m', 'Generated with Claude Code', '--', 'one.txt'))
    .toThrow('remove the attribution')
  git('commit', '--no-gpg-sign', '-m', 'Keep one', '--', 'one.txt')
  expect(git('show', '--format=', '--name-only', 'HEAD').trim()).toBe('one.txt')
  expect(git('diff', '--cached', '--name-only').trim()).toBe('two.txt')
  expect(run('git', ['config', 'core.hooksPath'], sibling).trim()).toBe(previous)
  await installInstanceHooks(sibling, packaged, run)
  expect(await instanceHookProblems(folder, run)).toEqual([])
  git('commit', '--no-gpg-sign', '-m', 'Keep two', '--', 'two.txt')
  expect(git('show', '--format=', '--name-only', 'HEAD').trim()).toBe('two.txt')
  expect((await readFile(join(folder, 'prior.log'), 'utf8')).split('\n').filter(Boolean)).toHaveLength(6)
})
