import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

// Every list here holds a stand-in. The real list is never read or written.
const STAND_IN = 'zq-stand-in-name'
const OTHER_STAND_IN = 'xv-other-stand-in'
const repoRoot = path.resolve(import.meta.dirname, '..')

let scratch: string
let repo: string
let listFile: string
let baseSha: string

const run = (command: string, args: string[], cwd: string, env: Record<string, string> = {}) =>
  spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH ?? '',
      HOME: path.join(scratch, 'home'),
      XDG_CONFIG_HOME: path.join(scratch, 'home', '.config'),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Name scan test',
      GIT_AUTHOR_EMAIL: 'name-scan@example.invalid',
      GIT_COMMITTER_NAME: 'Name scan test',
      GIT_COMMITTER_EMAIL: 'name-scan@example.invalid',
      ...env,
    },
  })

const git = (args: string[], cwd = repo) => {
  const result = run('git', ['-c', 'commit.gpgsign=false', ...args], cwd)
  expect(result.status, result.stderr).toBe(0)
  return result.stdout.trim()
}

const scan = (args: string[], env: Record<string, string> = {}, cwd = repo) =>
  run('node', ['scripts/check-names.mjs', ...args], cwd, { POSITRONIC_NAME_LIST_FILE: listFile, ...env })

const commit = (files: Record<string, string>, message: string) => {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(repo, file)), { recursive: true })
    writeFileSync(path.join(repo, file), text)
  }
  git(['add', ...Object.keys(files)])
  git(['commit', '-q', '-m', message])
  return git(['rev-parse', 'HEAD'])
}

const refused = (result: ReturnType<typeof run>, where: RegExp) => {
  expect(result.status).toBe(1)
  expect(result.stderr).toMatch(where)
  // The log names where the hit is and never repeats the name.
  expect(result.stdout + result.stderr).not.toContain(STAND_IN)
}

const event = (pull: Record<string, unknown>) => {
  const file = path.join(scratch, `event-${Math.random().toString(36).slice(2)}.json`)
  writeFileSync(
    file,
    JSON.stringify({
      pull_request: {
        title: 'Add a feature',
        body: 'Closes #1',
        head: { ref: 'feature-branch', sha: git(['rev-parse', 'HEAD']) },
        base: { ref: 'main', sha: baseSha },
        ...pull,
      },
    }),
  )
  return file
}

beforeAll(() => {
  scratch = mkdtempSync(path.join(tmpdir(), 'positronic-name-scan-'))
  repo = path.join(scratch, 'repo')
  mkdirSync(path.join(repo, 'scripts'), { recursive: true })
  mkdirSync(path.join(scratch, 'home', '.config'), { recursive: true })
  listFile = path.join(scratch, 'stand-in-list.txt')
  writeFileSync(listFile, `${STAND_IN}\n`)
  for (const file of ['check-names.mjs', 'name-scan-utils.mjs']) {
    copyFileSync(path.join(repoRoot, 'scripts', file), path.join(repo, 'scripts', file))
  }
  git(['init', '-q', '-b', 'main'])
  baseSha = commit({ 'scripts/check-names.mjs': '', 'scripts/name-scan-utils.mjs': '', 'README.md': 'clean\n' }, 'base')
  // Restore the real scripts: the scan lists its own entry point.
  for (const file of ['check-names.mjs', 'name-scan-utils.mjs']) {
    copyFileSync(path.join(repoRoot, 'scripts', file), path.join(repo, 'scripts', file))
  }
  git(['add', 'scripts'])
  git(['commit', '-q', '-m', 'add scan scripts'])
  baseSha = git(['rev-parse', 'HEAD'])
})

afterAll(() => rmSync(scratch, { recursive: true, force: true }))

describe('a clean change passes', () => {
  test('files', () => {
    expect(scan([]).status).toBe(0)
  })
  test('pull request event', () => {
    const head = commit({ 'feature.txt': 'clean line\n' }, 'clean message')
    const result = scan(['--event', event({ head: { ref: 'feature-branch', sha: head } })])
    expect(result.status, result.stderr).toBe(0)
    git(['reset', '-q', '--hard', baseSha])
  })
  test('the log says which list it read, and never a name', () => {
    // A list whose own path holds a name: the log must redact the path.
    const namedList = path.join(scratch, `list-${STAND_IN}.txt`)
    writeFileSync(namedList, `${STAND_IN}\n${OTHER_STAND_IN}\n`)
    const result = scan([], { POSITRONIC_NAME_LIST_FILE: namedList })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('Name list read: POSITRONIC_NAME_LIST_FILE ')
    expect(result.stdout).toContain('list-[listed name].txt (2 names)')
    expect(result.stdout + result.stderr).not.toContain(STAND_IN)
    expect(result.stdout + result.stderr).not.toContain(OTHER_STAND_IN)
  })
  test('a short name cannot leave part of a longer one in a redacted path', () => {
    const shorter = OTHER_STAND_IN.slice(0, 8)
    const namedList = path.join(scratch, `list-${OTHER_STAND_IN}.txt`)
    writeFileSync(namedList, `${shorter}\n${OTHER_STAND_IN}\n`)
    const result = scan([], { POSITRONIC_NAME_LIST_FILE: namedList })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('list-[listed name].txt (2 names)')
    expect(result.stdout).not.toContain(OTHER_STAND_IN.slice(8))
  })
  test('overlapping names leave no part of either in a redacted path', () => {
    // xv-oth and other-st overlap inside xv-other-stand-in.
    const namedList = path.join(scratch, `overlap-${OTHER_STAND_IN}.txt`)
    writeFileSync(namedList, `${OTHER_STAND_IN.slice(0, 6)}\n${OTHER_STAND_IN.slice(3, 11)}\n`)
    const result = scan([], { POSITRONIC_NAME_LIST_FILE: namedList })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain(`overlap-[listed name]${OTHER_STAND_IN.slice(11)}.txt (2 names)`)
  })
})

describe('a listed name is refused', () => {
  test('in a file line', () => {
    commit({ 'notes.txt': `a line with ${STAND_IN.toUpperCase()} in it\n` }, 'clean message')
    refused(scan([]), /Restricted name in contents: notes\.txt/)
    git(['reset', '-q', '--hard', baseSha])
  })

  test('in a file path', () => {
    commit({ [`${STAND_IN}.txt`]: 'clean\n' }, 'clean message')
    refused(scan([]), /Restricted name in path: /)
    git(['reset', '-q', '--hard', baseSha])
  })

  test('in a commit message', () => {
    const head = commit({ 'file.txt': 'clean\n' }, `message about ${STAND_IN}`)
    refused(scan(['--commits', `${baseSha}..${head}`]), /Restricted name in commit message: /)
    git(['reset', '-q', '--hard', baseSha])
  })

  test('in an added line of a commit', () => {
    const head = commit({ 'file.txt': `+ ${STAND_IN}\n` }, 'clean message')
    refused(scan(['--commits', `${baseSha}..${head}`]), /Restricted name in commit added lines: /)
    git(['reset', '-q', '--hard', baseSha])
  })

  test('in a branch name', () => {
    refused(scan(['--branch', `feature/${STAND_IN}-cleanup`]), /Restricted name in branch name/)
    expect(scan(['--branch', 'feature/cleanup']).status).toBe(0)
  })

  test('in a pull request body', () => {
    refused(scan(['--event', event({ body: `Closes #1\n\nSee ${STAND_IN}.` })]), /Restricted name in pull request body/)
  })

  test('in a pull request title', () => {
    refused(scan(['--event', event({ title: `Rename ${STAND_IN}` })]), /Restricted name in pull request title/)
  })

  test('in the pull request branch name', () => {
    const head = git(['rev-parse', 'HEAD'])
    refused(
      scan(['--event', event({ head: { ref: `${STAND_IN}-fix`, sha: head } })]),
      /Restricted name in pull request head branch name/,
    )
  })

  test('in a commit of the pull request, whatever the title says', () => {
    const head = commit({ 'file.txt': 'clean\n' }, `message about ${STAND_IN}`)
    refused(scan(['--event', event({ head: { ref: 'feature-branch', sha: head } })]), /Restricted name in commit message: /)
    git(['reset', '-q', '--hard', baseSha])
  })
})

describe('the real list cannot be switched off', () => {
  test('an environment stand-in does not hide a name from the list Git names', () => {
    const realStandIn = path.join(scratch, 'git-configured-list.txt')
    writeFileSync(realStandIn, `${OTHER_STAND_IN}\n`)
    git(['config', 'positronic.nameListFile', realStandIn])
    try {
      const result = scan(['--branch', `branch-${OTHER_STAND_IN}`])
      expect(result.status).toBe(1)
      expect(result.stderr).toMatch(/Restricted name in branch name/)
      expect(result.stderr).not.toContain(OTHER_STAND_IN)
    } finally {
      git(['config', '--unset', 'positronic.nameListFile'])
    }
  })

  test('a ~ in the Git setting reads the list in the home directory', () => {
    mkdirSync(path.join(scratch, 'home'), { recursive: true })
    writeFileSync(path.join(scratch, 'home', 'tilde-list.txt'), `${OTHER_STAND_IN}\n`)
    git(['config', 'positronic.nameListFile', '~/tilde-list.txt'])
    try {
      const result = scan(['--branch', `branch-${OTHER_STAND_IN}`])
      expect(result.status).toBe(1)
      expect(result.stderr).toMatch(/Restricted name in branch name/)
      expect(result.stderr).not.toContain(OTHER_STAND_IN)
    } finally {
      git(['config', '--unset', 'positronic.nameListFile'])
    }
  })

  test('a ~user Git cannot expand fails instead of being skipped', () => {
    git(['config', 'positronic.nameListFile', '~no-such-user-for-name-scan/list.txt'])
    try {
      const result = scan(['--branch', 'clean-branch'])
      expect(result.status).toBe(1)
      expect(result.stderr).toMatch(/cannot be read/)
    } finally {
      git(['config', '--unset', 'positronic.nameListFile'])
    }
  })

  test('an environment stand-in does not hide a name from the default list', () => {
    const defaultList = path.join(scratch, 'home', '.config', 'positronic', 'name-list.txt')
    mkdirSync(path.dirname(defaultList), { recursive: true })
    writeFileSync(defaultList, `${OTHER_STAND_IN}\n`)
    try {
      const result = scan(['--branch', `branch-${OTHER_STAND_IN}`])
      expect(result.status).toBe(1)
      expect(result.stderr).toMatch(/Restricted name in branch name/)
      expect(result.stderr).not.toContain(OTHER_STAND_IN)
    } finally {
      rmSync(path.dirname(defaultList), { recursive: true, force: true })
    }
  })
})

describe('a missing list stops the scan', () => {
  test('no list is configured', () => {
    const result = run('node', ['scripts/check-names.mjs'], repo)
    expect(result.status).toBe(1)
    expect(result.stderr).toMatch(/set POSITRONIC_NAME_LIST_FILE/)
  })

  test('the configured file cannot be read', () => {
    const result = scan([], { POSITRONIC_NAME_LIST_FILE: path.join(scratch, 'missing.txt') })
    expect(result.status).toBe(1)
    expect(result.stderr).toMatch(/cannot be read/)
  })

  test('the configured file is empty', () => {
    const empty = path.join(scratch, 'empty.txt')
    writeFileSync(empty, '\n \n')
    const result = scan([], { POSITRONIC_NAME_LIST_FILE: empty })
    expect(result.status).toBe(1)
    expect(result.stderr).toMatch(/no names/)
  })

  test('a range Git cannot walk fails closed', () => {
    const result = scan(['--commits', `${'0'.repeat(40)}..HEAD`])
    expect(result.status).toBe(1)
    expect(result.stderr).toMatch(/fetch full history/)
  })
})

describe('a self-hosted runner needs its own real list', () => {
  const selfHosted = { RUNNER_ENVIRONMENT: 'self-hosted' }

  test('fails when the runner .env sets no list', () => {
    const result = run('node', ['scripts/check-names.mjs'], repo, selfHosted)
    expect(result.status).toBe(1)
    expect(result.stderr).toMatch(/runner's \.env/)
  })

  test('does not fall back to the default list', () => {
    const defaultList = path.join(scratch, 'home', '.config', 'positronic', 'name-list.txt')
    mkdirSync(path.dirname(defaultList), { recursive: true })
    writeFileSync(defaultList, `${OTHER_STAND_IN}\n`)
    try {
      const result = run('node', ['scripts/check-names.mjs'], repo, selfHosted)
      expect(result.status).toBe(1)
    } finally {
      rmSync(path.dirname(defaultList), { recursive: true, force: true })
    }
  })

  test('refuses a list the job wrote into its temp directory', () => {
    const result = scan([], { ...selfHosted, RUNNER_TEMP: scratch })
    expect(result.status).toBe(1)
    expect(result.stderr).toMatch(/workspace or temp directory/)
  })

  test('accepts a list outside the job directories', () => {
    const jobTemp = path.join(scratch, 'job-temp')
    mkdirSync(jobTemp, { recursive: true })
    const result = scan([], { ...selfHosted, RUNNER_TEMP: jobTemp, GITHUB_WORKSPACE: repo })
    expect(result.status, result.stderr).toBe(0)
  })

  test('a GitHub-hosted runner may use a list in its temp directory', () => {
    const result = scan([], { RUNNER_ENVIRONMENT: 'github-hosted', RUNNER_TEMP: scratch })
    expect(result.status, result.stderr).toBe(0)
  })
})
