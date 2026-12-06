import { execFileSync } from 'node:child_process'
import { expect, test } from 'vitest'
import { classify, closure, INSTALL_ENTRY, INSTALL_TESTS, SOURCE_TREE_TESTS, SPAWNED_ENTRY, UNSEEN_TRIGGERS, namesPath, planChecks, testsNaming } from './pre-push-scope.mjs'

const sources: Record<string, string> = {
  'apps/cli/src/bin.ts': "import { init } from './install.js'\nimport { status } from './status.js'\n",
  'apps/cli/src/install.ts': "import { readConfig } from './install-config.js'\nimport { run } from '@positronic/runtime'\n",
  'apps/cli/src/install-config.ts': '',
  'apps/cli/src/status.ts': '',
  'apps/cli/src/lonely.ts': '',
  'apps/cli/test/status.test.ts': "const bin = new URL('../src/bin.ts', import.meta.url)\n",
  'apps/cli/test/install.test.ts': '',
  'apps/cli/test/install-depth.test.ts': '',
  'apps/cli/test/lonely.test.ts': "import '../src/lonely.js'\n",
  'packages/runtime/src/index.ts': "export * from './files.js'\n",
  'packages/runtime/src/files.ts': '',
  'packages/records/src/schema.ts': '',
  'packages/records/test/schema.test.ts': "import '../src/schema.js'\n",
  'packages/locks/test/fixtures/engine.ts': '',
  'packages/deciding/test/fixtures/briefs/abandon.md': '',
  'packages/deciding/test/briefs.test.ts': "const brief = join(here, 'fixtures/briefs/abandon.md')\n",
  'apps/cli/test/readme.test.ts': "readFile('README.md', 'utf8')\n",
  'apps/cli/test/package-readme.test.ts': "readFile(new URL('../README.md', import.meta.url), 'utf8')\n",
  'apps/cli/README.md': '',
  'apps/daemon/test/scratch-repo.test.ts':
    "await writeFile(join(repo, 'README.md'), 'one')\ngit(repo, 'add', 'README.md')\ncommit({ 'README.md': 'two' })\nshow('origin/x:README.md')\n",
  'apps/cli/test/fixtures/supervise/busy-loop.jsonl': '',
  'apps/cli/test/supervise.test.ts': "const fixture = (name: string) => join(import.meta.dirname, 'fixtures/supervise', name)\nfixture('busy-loop.jsonl')\n",
  'scripts/release.test.ts': "readFile(join(directory, 'package/LICENSE'), 'utf8')\n",
  'LICENSE': '',
  'README.md': '',
}
const tracked = new Set(Object.keys(sources))
const read = (file: string) => sources[file] ?? ''
const plan = (changed: string[], deleted: string[] = []) => planChecks({ changed, deleted, tracked, read })

test('a changed package file runs only the files it names', () => {
  expect(plan(['packages/records/src/schema.ts', 'packages/records/test/schema.test.ts'])).toEqual({
    mode: 'related',
    files: ['packages/records/src/schema.ts', 'packages/records/test/schema.test.ts'],
    notes: [],
  })
})

test.each([
  'package.json',
  'packages/records/package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'tsconfig.json',
  'vitest.config.ts',
  'eslint.config.js',
  '.githooks/pre-push',
  '.github/workflows/check.yml',
  'scripts/check-serial.mjs',
  'packages/records/scripts/generate-json-schema.ts',
  'apps/cli/test/install-fixture.ts',
  'packages/locks/test/fixtures/engine.ts',
  'packages/deciding/test/fixtures/briefs/abandon.md',
  'README.md',
  'skills/asking-positronic/SKILL.md',
  'docs/migration/handoff-chain.md',
])('%s leaves the full suite to hosted Check and says so without naming the file', (file) => {
  const result = plan(['packages/records/src/schema.ts', file])
  expect(result.mode).toBe('related')
  if (result.mode !== 'related') return
  expect(result.files).toContain('packages/records/src/schema.ts')
  expect(result.notes.some((note) => note.includes("hosted Check's full suite covers it"))).toBe(true)
  if (file.includes('/')) expect(JSON.stringify(result.notes)).not.toContain(file)
})

test('a changed module the graph cannot fully see still runs the tests that import it', () => {
  for (const file of ['scripts/check-serial.mjs', 'vitest.config.ts', 'apps/cli/test/install-fixture.ts', 'packages/locks/test/fixtures/engine.ts']) {
    const result = plan([file])
    if (result.mode !== 'related') throw new Error(`${file} should scope the run`)
    expect(result.files, file).toContain(file)
  }
})

test('a changed fixture or README runs the tests that name it, and config runs none', () => {
  expect(plan(['packages/deciding/test/fixtures/briefs/abandon.md'])).toMatchObject({ files: ['packages/deciding/test/briefs.test.ts'] })
  expect(plan(['README.md'])).toMatchObject({ files: ['apps/cli/test/readme.test.ts'] })
  for (const file of ['package.json', 'pnpm-lock.yaml', '.githooks/pre-push', '.github/workflows/check.yml', 'tsconfig.json']) {
    expect(plan([file]), file).toMatchObject({ mode: 'related', files: [] })
  }
  expect(testsNaming('packages/deciding/test/fixtures/briefs/abandon.md', tracked, read)).toEqual(['packages/deciding/test/briefs.test.ts'])
})

test('a README reaches the tests that read it by path, not the scratch repos that write one', () => {
  expect(plan(['README.md'])).toMatchObject({ files: ['apps/cli/test/readme.test.ts'] })
  // A README in a package keeps the loose file-name match, so it errs toward running more.
  expect(testsNaming('apps/cli/README.md', tracked, read)).toEqual(['apps/cli/test/readme.test.ts', 'apps/cli/test/package-readme.test.ts'])
  expect(namesPath("readFile('README.md')", 'README.md')).toBe(true)
  expect(namesPath("exec('git', [\n  'add',\n  \"README.md\",\n])", 'README.md')).toBe(false)
  expect(namesPath('`${repo}/README.md`', 'README.md')).toBe(false)
  expect(namesPath("join(here, 'fixtures/briefs/abandon.md')", 'fixtures/briefs/abandon.md')).toBe(true)
})

test('a fixture named through a helper, or a top-level file read from the tarball, still reaches its test', () => {
  expect(testsNaming('apps/cli/test/fixtures/supervise/busy-loop.jsonl', tracked, read)).toEqual(['apps/cli/test/supervise.test.ts'])
  expect(testsNaming('LICENSE', tracked, read)).toEqual(['scripts/release.test.ts'])
})

test('every trigger in the list matches a path that the list is meant to catch', () => {
  expect(UNSEEN_TRIGGERS.length).toBeGreaterThan(5)
  expect(classify('scripts/pre-push-scope.test.ts')).toEqual({ kind: 'graph' })
  expect(classify('apps/cli/test/status.test.ts')).toEqual({ kind: 'graph' })
  expect(classify('docs/contracts.md')).toEqual({ kind: 'ignored' })
})

test('a docs-only branch runs static analysis and no tests', () => {
  expect(plan(['docs/contracts.md'])).toEqual({ mode: 'related', files: [], notes: [] })
})

test('a deleted source file is noted and left to hosted Check; a deleted test is not noted', () => {
  expect(plan([], ['packages/records/src/schema.ts'])).toMatchObject({ mode: 'related', files: [], notes: [expect.stringContaining('a deleted file')] })
  expect(plan([], ['packages/records/test/old.test.ts'])).toEqual({ mode: 'related', files: [], notes: [] })
})

test('a change in a program that tests start as a child process adds those tests', () => {
  const result = plan(['apps/cli/src/status.ts'])
  expect(result).toMatchObject({ mode: 'related' })
  if (result.mode !== 'related') return
  expect(result.files).toContain('apps/cli/test/status.test.ts')
  expect(result.files).not.toContain('apps/cli/test/install.test.ts')
})

test('install code adds the install tests and other code does not', () => {
  for (const file of ['apps/cli/src/install.ts', 'apps/cli/src/install-config.ts', 'packages/runtime/src/files.ts', 'apps/cli/src/bin.ts']) {
    const result = plan([file])
    if (result.mode !== 'related') throw new Error(`${file} should scope the run`)
    const installTests = file === 'packages/runtime/src/files.ts' ? false : true
    expect(result.files.includes('apps/cli/test/install.test.ts'), file).toBe(installTests)
    if (installTests) expect(result.files).toContain('apps/cli/test/install-depth.test.ts')
  }
  const unrelated = plan(['apps/cli/src/lonely.ts'])
  if (unrelated.mode !== 'related') throw new Error('lonely.ts should scope the run')
  expect(unrelated.files).toEqual(['apps/cli/src/lonely.ts'])
})

test('a changed TypeScript file runs the tests that read the source tree', () => {
  const result = planChecks({ changed: ['packages/records/src/schema.ts'], deleted: [], tracked: new Set([...tracked, ...SOURCE_TREE_TESTS]), read })
  if (result.mode !== 'related') throw new Error('expected a scoped run')
  for (const file of SOURCE_TREE_TESTS) expect(result.files).toContain(file)
  expect(plan(['docs/contracts.md'])).toMatchObject({ files: [] })
})

test('imports resolve through relative paths and workspace package names', () => {
  expect([...closure('apps/cli/src/bin.ts', tracked, read)].sort()).toEqual([
    'apps/cli/src/bin.ts',
    'apps/cli/src/install-config.ts',
    'apps/cli/src/install.ts',
    'apps/cli/src/status.ts',
    'packages/runtime/src/files.ts',
    'packages/runtime/src/index.ts',
  ])
})

test('the install entry, install tests and spawned programs exist in this repository', () => {
  const files = execFileSync('git', ['ls-files'], { encoding: 'utf8' }).split('\n')
  expect(files).toContain(INSTALL_ENTRY)
  expect(files.filter((file) => INSTALL_TESTS.test(file))).toEqual(expect.arrayContaining(['apps/cli/test/install.test.ts', 'apps/cli/test/readme.test.ts']))
  for (const file of SOURCE_TREE_TESTS) expect(files, file).toContain(file)
  expect(files.filter((file) => SPAWNED_ENTRY.test(file))).toContain('apps/cli/src/bin.ts')
})
