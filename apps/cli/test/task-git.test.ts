import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it } from 'vitest'

const cli = fileURLToPath(new URL('../src/bin.ts', import.meta.url))
const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function checkout() {
  const cwd = mkdtempSync(join(tmpdir(), 'task-git-'))
  roots.push(cwd)
  const env = {
    HOME: cwd, XDG_CONFIG_HOME: cwd, XDG_STATE_HOME: cwd, XDG_CACHE_HOME: cwd,
    PATH: cwd + ':' + process.env['PATH'], GIT_CONFIG_NOSYSTEM: '1',
  }
  const git = (...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim()
  const run = (...args: string[]) => spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), cli, ...args],
    { cwd, env, encoding: 'utf8', timeout: 25000 })
  const write = (file: string, body: string) => writeFileSync(join(cwd, file), body, { mode: 0o755 })
  git('init', '-q', '-b', 'topic')
  git('config', 'user.name', 'Fixture')
  git('config', 'user.email', 'fixture@example.invalid')
  git('commit', '--allow-empty', '-qm', 'start')
  return { cwd, git, run, write }
}

it('requires literal files and leaves unrelated staged work alone', () => {
  const { git, write, run } = checkout()
  write('one file', 'yes')
  write('other', 'no')
  write('--help', 'yes')
  git('add', 'other')
  for (const files of [[], ['.'], ['*']]) expect(run('commit', '-m', 'test', '--', ...files).status).toBe(2)
  const result = run('commit', '-m', 'test', '--', 'one file', '--help')
  expect(result.status, result.stderr).toBe(0)
  expect(git('show', '--format=', '--name-only')).toBe('--help\none file')
  expect(git('diff', '--cached', '--name-only')).toBe('other')
})

it('records the unsigned retry in history when the signer hangs', () => {
  const { git, write, run } = checkout()
  write('slow', '#!/bin/sh\nexec sleep 18\n')
  git('config', 'gpg.program', './slow')
  git('config', 'commit.gpgsign', 'true')
  write('note', 'yes')
  const result = run('commit', '-m', 'test', '--', 'note')
  expect(result.status, result.stderr).toBe(0)
  expect(result.stdout).toContain('commit.unsigned')
  expect(git('log', '-1', '--format=%B')).toContain('Unsigned-Reason: signing timeout')
})

it('pushes the current branch through the shared fallback without rewriting origin', () => {
  const { git, write, run } = checkout()
  const url = 'git@github.com:org/repo.git'
  git('remote', 'add', 'origin', url)
  write('git', `#!/bin/sh
case "$*" in
  *"push --no-follow-tags"*" origin "*) echo 'Permission denied (publickey).' >&2; exit 1;;
  *"gh auth git-credential"*" https://github.com/org/repo.git "*:refs/heads/topic) exit 0;;
  remote*) exec "${gitPath()}" "$@";;
  *push*) exit 1;;
  *) exec "${gitPath()}" "$@";;
esac
`)
  const result = run('push')
  expect(result.status, result.stderr).toBe(0)
  expect(git('remote', 'get-url', 'origin')).toBe(url)
})

function gitPath() {
  return execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
}

it('creates one draft, then edits its text, and stops on lookup failure', () => {
  const { cwd, git, write, run } = checkout()
  git('remote', 'add', 'origin', 'git@github.com:org/repo.git')
  write('body', 'description')
  write('gh', `#!/bin/sh
echo "$*" >> calls
case "$2" in
  list) cat existing;;
  create) echo '[{"number":7,"isCrossRepository":false}]' > existing;;
  edit) echo broken > existing;;
  *) exit 1;;
esac
`)
  write('existing', '[]')
  const open = (title: string) => run('pr', 'open', '--title', title, '--body-file', 'body')
  const first = open('first')
  expect(first.status, first.stderr).toBe(0)
  expect(open('second').status).toBe(0)
  expect(open('third').status).toBe(1)
  const calls = readFileSync(join(cwd, 'calls'), 'utf8').trim().split('\n')
  expect(calls.map(line => line.split(' ')[1])).toEqual(['list', 'create', 'list', 'edit', 'list'])
  expect(calls[1]).toContain('--draft')
  expect(calls[1]).toContain('--head topic')
  expect(calls[3]).toContain('edit 7')
  expect(calls[3]).toContain('--title second --body-file body')
})

it('does not mistake a slow hook for a locked signing key', () => {
  const { git, write, run } = checkout()
  write('.git/hooks/pre-commit', '#!/bin/sh\nif test ! -f seen; then touch seen; sleep 11; exit 1; fi\n')
  write('note', 'yes')
  const result = run('commit', '-m', 'test', '--', 'note')
  expect(result.status).toBe(1)
  expect(git('log', '-1', '--format=%s')).toBe('start')
})
