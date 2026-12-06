// @ts-check
// Decides what the pre-push hook runs after the fast guards: the tests this branch can reach
// (`vitest related`). Hosted Check runs the full suite on every PR, so a change the import graph
// cannot see (a hook, a workflow, package.json, a fixture) gets a note here, not a second full run.
// Only an unknown scope (no base to diff against, or a pushed commit that is not HEAD) runs it.
//
// Output on stdout, for .githooks/pre-push:
//   `full<TAB><reason>`            run `pnpm check`
//   `related` + one file per line  run `vitest related` on those files
//   `serial<TAB><file>`            run the live timing project serially when affected
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isLiveTimingTest } from './live-timing-tests.js'

/**
 * The one list of changes the import graph cannot see, so no `vitest related` run covers them all.
 * A match is noted and left to Check's full suite; a match that is itself a module still goes to
 * `vitest related` for the tests that import it. Any other file that is not a module is noted the
 * same way (see `classify`), apart from `IGNORED`.
 * @type {ReadonlyArray<readonly [RegExp, string]>}
 */
export const UNSEEN_TRIGGERS = [
  [/(^|\/)package\.json$/, 'package.json'],
  [/^pnpm-(lock|workspace)\.yaml$/, 'lockfile or workspace file'],
  [/(^|\/)tsconfig[^/]*\.json$/, 'tsconfig'],
  [/(^|\/)(vitest|eslint)\.config\.[cm]?[jt]s$/, 'vitest or eslint config'],
  [/^\.githooks\//, 'git hook'],
  [/^\.github\//, 'workflow file'],
  [/^(packages\/[^/]+\/)?scripts\/(?!.*\.test\.ts$)/, 'repository script'],
  [/(^|\/)test\/(?!.*\.test\.ts$)/, 'shared test helper or fixture'],
]

/** Changes that no test reads: top-level prose in docs/. The name scan still covers them. */
export const IGNORED = /^docs\/[^/]+\.md$/

/**
 * Tests that run the install route end to end. They build a release, so imports never reach the code.
 * "Install code" is `apps/cli/src` as reached from this entry, plus the CLI's bin; package code is covered by its own tests.
 */
export const INSTALL_ENTRY = 'apps/cli/src/install.ts'
export const INSTALL_TESTS = /^apps\/cli\/test\/(install[^/]*|readme)\.test\.ts$/

/**
 * Tests that read or bundle the source tree from disk and import none of it. They run whenever any
 * TypeScript file changes, so a new violation anywhere in the tree meets its guard.
 */
export const SOURCE_TREE_TESTS = [
  'packages/deciding/test/purity.test.ts',
  'packages/runtime/test/conflicts/r-herdr-session-against-background-job.test.ts',
  'apps/cli/test/one-writer.test.ts',
  'apps/cli/test/conflicts/j-herdr-session-against-herdr-session.test.ts',
]

/** Programs that tests start as child processes. Imports never reach their code. */
export const SPAWNED_ENTRY = /^apps\/[^/]+\/src\/bin\.ts$/

const isTest = (/** @type {string} */ file) => /\.test\.ts$/.test(file)

/** Files Vitest's module graph can follow: a test that imports one is found by `vitest related`. */
const isModule = (/** @type {string} */ file) => /\.(ts|mts|cts|js|mjs|cjs)$/.test(file)

/**
 * `unseen` carries `module: true` when the file still belongs in `vitest related`.
 * @param {string} file
 * @returns {{ kind: 'unseen', reason: string, module: boolean } | { kind: 'ignored' } | { kind: 'graph' }}
 */
export function classify(file) {
  for (const [pattern, reason] of UNSEEN_TRIGGERS) {
    if (pattern.test(file)) return { kind: 'unseen', reason, module: isModule(file) }
  }
  if (IGNORED.test(file)) return { kind: 'ignored' }
  if (!file.endsWith('.ts')) return { kind: 'unseen', reason: 'a file outside the import graph', module: isModule(file) }
  return { kind: 'graph' }
}

/** Config the whole suite reads. A test that names one is no closer to it than any other test. */
const SUITE_WIDE = new Set(['package.json', 'lockfile or workspace file', 'tsconfig', 'vitest or eslint config', 'git hook', 'workflow file'])

/**
 * Tests that read `file` from disk: they name its path, or its file name from inside its package
 * (`apps/<x>/`, `packages/<x>/`; the whole repo for a top-level file). The top-level README must
 * be named as a whole string (see `namesPath`). A fixture or the README reaches its tests this way,
 * though no import does.
 * @param {string} file @param {ReadonlySet<string>} tracked @param {(file: string) => string} read
 */
export function testsNaming(file, tracked, read) {
  const scope = /^(apps|packages|renderers|skeleton|guard)\/[^/]+\//.exec(file)?.[0] ?? ''
  const name = posix.basename(file)
  return [...tracked].filter((test) => {
    if (!isTest(test) || !test.startsWith(scope)) return false
    const source = read(test)
    // Every file but the top-level README keeps the loose match on its file name: tests build a
    // fixture's path from parts (`join(import.meta.dirname, 'fixtures/supervise', name)`) and read
    // `LICENSE` out of the packed tarball as `package/LICENSE`, and missing a test here lets a
    // broken file through with no Vitest run. Scratch repos write a `README.md` of their own, so
    // only the top-level README must be named as a whole string.
    if (file !== 'README.md') return source.includes(file) || source.includes(name)
    return namesPath(source, file)
  })
}

/**
 * Whether `source` names `path`. A path with a folder in it is specific enough to match anywhere.
 * A bare file name (`README.md`) matches only as a whole string that stands alone: one after a
 * comma is a later argument or list item, such as `join(repo, 'README.md')` or
 * `git add README.md` in a scratch repo, and one before a colon is an object key.
 * @param {string} source @param {string} path
 */
export function namesPath(source, path) {
  if (path.includes('/')) return source.includes(path)
  const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(?<!,\\s*)(['"\`])${escaped}\\1(?!\\s*:)`).test(source)
}

/** The note for changes `vitest related` cannot fully cover. It names a kind of file, never a path. */
export const unseenNote = (/** @type {string} */ reason) =>
  `${reason} changed: no import reaches all of it, so hosted Check's full suite covers it`

/**
 * Files a source file imports, as tracked repo paths.
 * @param {string} file @param {string} source @param {ReadonlySet<string>} tracked
 */
function importsOf(file, source, tracked) {
  /** @type {string[]} */
  const found = []
  for (const match of source.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)['"]([^'"]+)['"]/g)) {
    const specifier = match[1] ?? ''
    const candidate = specifier.startsWith('.')
      ? posix.join(posix.dirname(file), specifier).replace(/\.js$/, '.ts')
      : specifier.replace(/^@positronic\/(.+)$/, 'packages/$1/src/index.ts')
    if (tracked.has(candidate)) found.push(candidate)
  }
  return found
}

/**
 * Every file reachable from `entry` through imports.
 * @param {string} entry @param {ReadonlySet<string>} tracked @param {(file: string) => string} read
 */
export function closure(entry, tracked, read) {
  if (!tracked.has(entry)) return new Set()
  const seen = new Set([entry])
  const queue = [entry]
  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    for (const next of importsOf(file, read(file), tracked)) {
      if (!seen.has(next)) {
        seen.add(next)
        queue.push(next)
      }
    }
  }
  return seen
}

/**
 * Tests that start `entry` as a child process. They name it, and none imports it.
 * @param {string} entry @param {ReadonlySet<string>} tracked @param {(file: string) => string} read
 */
function testsSpawning(entry, tracked, read) {
  const appTests = `${entry.slice(0, entry.indexOf('/src/'))}/test/`
  return [...tracked].filter((file) => {
    if (!isTest(file)) return false
    const source = read(file)
    return source.includes(entry) || (file.startsWith(appTests) && source.includes('src/bin.ts'))
  })
}

/**
 * @typedef {{ mode: 'full', reason: string }
 *   | { mode: 'related', files: string[], notes: string[] }} Plan
 */

/**
 * @param {{ changed: string[], deleted: string[], tracked: ReadonlySet<string>, read: (file: string) => string }} input
 * @returns {Plan}
 */
export function planChecks({ changed, deleted, tracked, read }) {
  /** @type {Set<string>} */
  const unseen = new Set()
  if (deleted.some((file) => !isTest(file) && !IGNORED.test(file))) unseen.add('a deleted file')
  /** @type {string[]} */
  const files = []
  let moduleChanged = false
  for (const file of changed) {
    const verdict = classify(file)
    if (verdict.kind === 'graph' || (verdict.kind === 'unseen' && verdict.module)) moduleChanged = true
    if (verdict.kind === 'unseen') {
      unseen.add(verdict.reason)
      if (verdict.module) files.push(file)
      else if (!SUITE_WIDE.has(verdict.reason)) files.push(...testsNaming(file, tracked, read))
    }
    if (verdict.kind === 'graph') files.push(file)
  }

  /** @type {string[]} */
  const notes = [...unseen].map(unseenNote)
  if (moduleChanged) files.push(...SOURCE_TREE_TESTS.filter((file) => tracked.has(file)))
  const entries = [...tracked].filter((file) => SPAWNED_ENTRY.test(file))
  for (const entry of entries) {
    if (!files.some((file) => closure(entry, tracked, read).has(file))) continue
    const spawning = testsSpawning(entry, tracked, read)
    files.push(...spawning)
    notes.push(`${entry} reaches this change: added ${spawning.length} tests that run it`)
  }
  const installCode = new Set([...closure(INSTALL_ENTRY, tracked, read)].filter((file) => file.startsWith('apps/cli/src/')))
  const bin = entries.find((entry) => entry.startsWith('apps/cli/'))
  if (bin) installCode.add(bin)
  if (files.some((file) => installCode.has(file))) {
    const install = [...tracked].filter((file) => INSTALL_TESTS.test(file))
    files.push(...install)
    notes.push(`install code changed: added ${install.length} install tests`)
  }
  return { mode: 'related', files: [...new Set(files)].sort(), notes }
}

/** @param {string[]} args */
const git = (args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })

/** @param {string} base @param {string[]} pushed @returns {Plan} */
function planForRepo(base, pushed) {
  const head = git(['rev-parse', 'HEAD']).trim()
  const mergeBase = (() => {
    try {
      return git(['merge-base', 'HEAD', base]).trim()
    } catch {
      return ''
    }
  })()
  if (!mergeBase) return { mode: 'full', reason: `no ${base} to diff against` }
  const elsewhere = pushed.find((sha) => sha !== head)
  if (elsewhere) return { mode: 'full', reason: 'a pushed commit is not the checked-out HEAD' }

  const lines = git(['-c', 'core.quotepath=false', 'diff', '--name-status', '--no-renames', mergeBase, 'HEAD']).split('\n')
  /** @type {string[]} */ const changed = []
  /** @type {string[]} */ const deleted = []
  for (const line of lines) {
    const [status, ...rest] = line.split('\t')
    const path = rest.join('\t')
    if (!status || !path) continue
    ;(status.startsWith('D') ? deleted : changed).push(path)
  }
  const tracked = new Set(git(['-c', 'core.quotepath=false', 'ls-files']).split('\n').filter(Boolean))
  return planChecks({ changed, deleted, tracked, read: (file) => readFileSync(file, 'utf8') })
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // Usage: pre-push-scope.mjs [--base <ref>] [<pushed sha>...]
  const args = process.argv.slice(2)
  const baseAt = args.indexOf('--base')
  const base = (baseAt >= 0 && args[baseAt + 1]) || 'origin/main'
  const pushed = args.filter((arg) => /^[0-9a-f]{40,64}$/.test(arg))
  const plan = planForRepo(base, pushed)
  if (plan.mode === 'full') {
    process.stdout.write(`full\t${plan.reason}\n`)
  } else {
    for (const note of plan.notes) process.stderr.write(`pre-push: ${note}\n`)
    const relatedFiles = plan.files.filter((file) => !isLiveTimingTest(file))
    const serialFiles = plan.files.filter(isLiveTimingTest)
    process.stdout.write(['related', ...relatedFiles, ...serialFiles.map((file) => `serial\t${file}`)].join('\n') + '\n')
  }
}
