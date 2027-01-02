import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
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
  const runFrom = (folder: string, ...args: string[]) => spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), cli, ...args],
    { cwd: folder, env, encoding: 'utf8', timeout: 25000 })
  const run = (...args: string[]) => runFrom(cwd, ...args)
  const write = (file: string, body: string) => writeFileSync(join(cwd, file), body, { mode: 0o755 })
  git('init', '-q', '-b', 'topic')
  git('config', 'user.name', 'Fixture')
  git('config', 'user.email', 'fixture@example.invalid')
  git('commit', '--allow-empty', '-qm', 'start')
  return { cwd, git, run, runFrom, write }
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
  *"push --porcelain"*" origin "*) echo 'Permission denied (publickey).' >&2; exit 128;;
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

it('commits a literal staged deletion alongside additions and preserves unrelated staged deletions', () => {
  const { cwd, git, write, run } = checkout()
  for (const file of ['note[1]', 'other', 'unstaged']) write(file, 'before')
  git('add', '.')
  git('commit', '-qm', 'track notes')
  git('rm', 'note[1]', 'other')
  rmSync(join(cwd, 'unstaged'))
  write('new note', 'after')

  const result = run('commit', '-m', 'update notes', '--', 'note[1]', 'unstaged', 'new note')
  expect(result.status, result.stderr).toBe(0)
  expect(git('diff-tree', '--no-commit-id', '--name-status', '-r', 'HEAD'))
    .toBe('A\tnew note\nD\tnote[1]\nD\tunstaged')
  expect(git('diff', '--cached', '--name-status')).toBe('D\tother')
})

it('commits a staged deletion outside the current subdirectory', () => {
  const { cwd, git, write, runFrom } = checkout()
  const child = join(cwd, 'child')
  mkdirSync(child)
  write('note', 'before')
  git('add', 'note')
  git('commit', '-qm', 'track note')
  git('rm', 'note')

  const result = runFrom(child, 'commit', '-m', 'delete note', '--', '../note')
  expect(result.status, result.stderr).toBe(0)
  expect(git('diff-tree', '--no-commit-id', '--name-status', '-r', 'HEAD')).toBe('D\tnote')
})

it.each([
  ['an ignored file', '.env', (cwd: string) => {
    writeFileSync(join(cwd, '.git/info/exclude'), '.env\n')
    writeFileSync(join(cwd, '.env'), 'local-only')
  }],
  ['a visible file', 'note', (cwd: string) => writeFileSync(join(cwd, 'note'), 'local-only')],
  ['a dangling symlink', 'note', (cwd: string) => symlinkSync('local-only', join(cwd, 'note'))],
  ['a folder', 'note', (cwd: string) => mkdirSync(join(cwd, 'note'))],
])('refuses a staged deletion when %s is still at the path', (_kind, file, restore) => {
  const { cwd, git, write, run } = checkout()
  for (const name of [file, 'other']) write(name, 'before')
  git('add', '.')
  git('commit', '-qm', 'track')
  git('rm', '-q', file)
  restore(cwd)
  write('other', 'after')

  const result = run('commit', '-m', 'untrack', '--', file, 'other')
  expect(git('log', '-1', '--format=%s')).toBe('track')
  expect(result.status).toBe(1)
  expect(result.stderr).toContain('the path still exists: ' + file)
  expect(git('diff', '--cached', '--name-status')).toBe('D\t' + file)

  rmSync(join(cwd, file), { recursive: true })
  expect(run('commit', '-m', 'untrack', '--', file, 'other').status).toBe(0)
  expect(git('diff-tree', '--no-commit-id', '--name-status', '-r', 'HEAD')).toBe(`D\t${file}\nM\tother`)
})

it('refuses a file reached through a symlink that replaced its folder', () => {
  const { cwd, git, write, run } = checkout()
  mkdirSync(join(cwd, 'folder'))
  write('folder/note', 'before')
  git('add', 'folder')
  git('commit', '-qm', 'track')
  renameSync(join(cwd, 'folder'), join(cwd, 'elsewhere'))
  write('elsewhere/note', 'local-only')
  symlinkSync('elsewhere', join(cwd, 'folder'))

  const result = run('commit', '-m', 'update', '--', 'folder/note')
  expect(git('show', 'HEAD:folder/note')).toBe('before')
  expect(result.status).toBe(1)
})

it.each(['staged', 'unstaged'])('refuses the unsigned retry when a hook undoes the %s deletion', (kind) => {
  const { cwd, git, write, run } = checkout()
  write('note', 'before')
  git('add', 'note')
  git('commit', '-qm', 'track')
  if (kind === 'staged') git('rm', '-q', 'note')
  else rmSync(join(cwd, 'note'))
  write('.git/hooks/pre-commit', '#!/bin/sh\necho local-only > note\n')
  write('slow', '#!/bin/sh\nexec sleep 18\n')
  git('config', 'gpg.program', './slow')
  git('config', 'commit.gpgsign', 'true')

  const result = run('commit', '-m', 'delete', '--', 'note')
  expect(git('show', 'HEAD:note')).toBe('before')
  expect(result.status).toBe(1)
  expect(result.stderr).toContain('the path still exists: note')
})

it('recreates a deleted remote branch despite an unchanged tracking ref', () => {
  const { git, run } = checkout()
  git('init', '--bare', '-b', 'topic', 'receiver.git')
  git('remote', 'add', 'origin', './receiver.git')
  git('push', 'origin', 'topic')
  git('--git-dir=receiver.git', 'update-ref', '-d', 'refs/heads/topic')

  const result = run('push')
  expect(result.status, result.stderr).toBe(0)
  expect(git('ls-remote', 'origin', 'refs/heads/topic')).toBe(git('rev-parse', 'HEAD') + '\trefs/heads/topic')
  expect(result.stdout).toBe('pushed\n')
  expect(run('push').stdout).toBe('up-to-date\n')
})

it.each(['Permission denied (publickey).', 'VAULT_LOCKED'])('preserves a real hook refusal mentioning %s', (diagnostic) => {
  const { git, run, write } = checkout()
  git('init', '--bare', '-b', 'topic', 'receiver.git')
  git('remote', 'add', 'origin', 'git@github.com:org/repo.git')
  git('config', 'url../receiver.git.insteadOf', 'https://github.com/org/repo.git')
  write('ssh', '#!/bin/sh\nexec git-receive-pack ./receiver.git\n')
  write('.git/hooks/pre-push', `#!/bin/sh
if test "$1" = origin; then
  echo '${diagnostic}' >&2
  exit 1
fi
`)

  const result = run('push')
  expect(git('ls-remote', './receiver.git', 'refs/heads/topic')).toBe('')
  expect(result.status).toBe(1)
  expect(result.stderr).toContain(diagnostic)
})

it('redacts credentials printed by a real local pre-push hook', () => {
  const { git, run, write } = checkout()
  git('init', '--bare', '-b', 'topic', 'receiver.git')
  git('remote', 'add', 'origin', './receiver.git')
  const token = 'ghp_' + 'a'.repeat(36)
  const jwt = 'fixtureHeader.fixturePayload.fixtureSignature'
  const wrapped = 'fixtureWrappedSuffix'
  const headerSuffix = 'fixtureHeaderSuffix'
  write('.git/hooks/pre-push', `#!/bin/sh
echo 'Push refused by policy' >&2
echo 'https://fixture-user:fixture-password@example.invalid/org/repo.git?private_token=fixture-query&view=all' >&2
echo '> Authorization: Basic fixture-basic' >&2
echo 'hook token: ${token}' >&2
printf '\\033[31mghs_42_${jwt}\\033[0m\\n' >&2
printf '\\033[31mhttps://fixture-color:fixture-password@example.invalid/org/repo.git\\033[0m\\n' >&2
printf '\\033[31mAuthorization: Bearer\\033[0m\\n  fixture-folded\\n' >&2
printf "hook token: '%s\\n%s'\\n" '${token}' '${wrapped}' >&2
printf 'Authorization: Bearer ${token}\\n  ${headerSuffix}\\n' >&2
echo 'See repository policy for help.' >&2
exit 1
`)

  for (const name of ['gh', 'herdr', 'systemctl']) write(name, '#!/bin/sh\nexit 1\n')
  const result = run('push')
  expect(result.status).toBe(1)
  expect(result.stderr).toContain('Push refused by policy')
  expect(result.stderr).toContain('https://example.invalid/org/repo.git?private_token=[redacted]&view=all')
  expect(result.stderr).toContain('See repository policy for help.')
  const secrets = [
    'fixture-user', 'fixture-password', 'fixture-basic', 'fixture-query', token,
    jwt, 'fixture-color', 'fixture-folded', wrapped, headerSuffix,
  ]
  for (const secret of secrets) {
    expect(result.stderr).not.toContain(secret)
  }
})

it.each([
  ['unindented Basic', 'Authorization: Basic YWJj\nZGVm\nZ2hpamtsPQ==', 'ZGVm', 'Z2hpamtsPQ=='],
  ['indented Bearer', 'Authorization: Bearer opaqueFirst\n  opaqueSecond', 'opaqueFirst', 'opaqueSecond'],
  ['header on its own line', 'Authorization:\n  Bearer opaqueThird\n  opaqueFourth', 'opaqueThird', 'opaqueFourth'],
  ['quoted Basic', 'Authorization: Basic "opaqueFifth\n  opaqueSixth"', 'opaqueFifth', 'opaqueSixth'],
  ['quoted Bearer on its own line', 'Authorization: Bearer\n  "opaque:seventh/eighth"', 'opaque:seventh', 'eighth'],
  ['prefixed CRLF', 'remote: Proxy-Authorization: Basic YWJj\r\nremote: ZGVm\r\nremote: Z2hpamtsPQ==', 'ZGVm', 'Z2hpamtsPQ=='],
])('redacts a wrapped %s credential during push', (_, diagnostic, firstSecret, lastSecret) => {
  const { git, run, write } = checkout()
  git('init', '--bare', '-b', 'topic', 'receiver.git')
  git('remote', 'add', 'origin', './receiver.git')
  write('.git/hooks/pre-push', `#!/bin/sh
printf '%s\\n' '${diagnostic}' 'Push refused by policy.' >&2
exit 1
`)
  for (const name of ['gh', 'herdr', 'systemctl']) write(name, '#!/bin/sh\nexit 1\n')

  const result = run('push')
  expect(result.status).toBe(1)
  expect(result.stderr).toContain('Authorization: [redacted]\nPush refused by policy.')
  expect(result.stderr).not.toContain(firstSecret)
  expect(result.stderr).not.toContain(lastSecret)
})
