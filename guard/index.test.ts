import { execFile } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import ts from 'typescript'
import { expect, it } from 'vitest'

const first = { id: 'FM-PM-01', level: 1, name: 'Classifier refusal' }
const second = { id: 'FM-IN-01', level: 2, name: 'Install source unavailable' }

it('requires a test even for a level-1 mode with a reason', () => {
  expect(() => coverage({ ...first, reason: 'open' })).toThrow(/requires a test/)
})

it('requires a test or a written reason at level 2', () => {
  expect(() => coverage(second)).toThrow(/reason/)
  expect(() => coverage({ ...second, tests: [], reason: '  ' })).toThrow(/reason/)
})

it('counts open work separately from explained exceptions', () => {
  expect(coverage({ ...second, reason: 'open' })).toBe('open')
  expect(coverage({ ...second, reason: 'Checked by the installation smoke test.' })).toBe('excused')
  expect(() => coverage({ ...second, reason: 'later' })).toThrow(/reason/)
})

it('checks every test path and refuses missing tests', () => {
  expect(() => coverage({ ...second, tests: ['guard/level-1/fm-mc-03-disk-fills.test.ts', 'guard/missing.test.ts'] })).toThrow(/missing/)
})

it('requires a level-2 test call in code', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'positronic-guard-source-'))
  const file = join(scratch, 'guard.test.ts')
  const original = readFileSync(resolve(root, 'scripts/require-node-version.test.ts'), 'utf8')
  const directCall = "it('example', () => {})"
  const vitestImport = "import { it } from 'vitest'\n"
  const sourcesWithoutTests = [
    '/*\n' + original + '\n*/',
    '// ' + directCall,
    'const example = `\n' + directCall + '\n`',
    'const example = "' + directCall + '"',
    vitestImport,
    'const it = () => {}\n' + directCall,
    vitestImport + 'function example(it: () => void) {\n' + directCall + '\n}',
  ]
  try {
    for (const source of sourcesWithoutTests) {
      writeFileSync(file, source)
      expect(hasTestDeclaration(file), source).toBe(false)
    }
    for (const source of [
      original,
      "import { test } from 'vitest'\ntest('example', () => {})",
      "import { it as guard } from 'vitest'\nguard('example', () => {})",
    ]) {
      writeFileSync(file, source)
      expect(hasTestDeclaration(file), source).toBe(true)
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

it('rejects absolute paths, traversal and links outside the repository', () => {
  for (const path of ['/other.test.ts', '../other.test.ts', 'guard/../../other.test.ts']) {
    expect(() => coverage({ ...second, tests: [path] })).toThrow(/outside/)
  }
  expect(() => testFile('guard/link.test.ts', () => resolve(root, '../other.test.ts'))).toThrow(/outside/)
})

it('requires the level-1 guard to name its mode', () => {
  const file = resolve(root, 'guard/level-1/fm-mc-03-disk-fills.test.ts')
  const results = {
    testResults: [{ name: file, assertionResults: [
      { status: 'passed', title: 'prevents disk exhaustion', ancestorTitles: ['FM-MC-03: disk guard'] },
    ] }],
  }
  expect(() => requirePassingGuard(first.id, file, results)).toThrow(/FM-PM-01/)
})

it('requires a passing test with the mode ID in its title or a containing suite', async () => {
  // Keep the fixture resolvable from this checkout, outside default test discovery.
  const fixture = mkdtempSync(join(root, 'node_modules', '.tmp-guard-'))
  try {
    writeFileSync(join(fixture, 'vitest.config.mjs'), 'export default {}')
    const file = join(fixture, 'disabled.test.ts')
    writeFileSync(file, `
      import { describe, it as test, beforeEach } from 'vitest'
      describe('FM-OPT-01: options', () => {
        test('guard', { skip: true }, () => {})
      })
      test.skip('FM-SKP-01: skip modifier', () => {})
      test.todo('FM-TDO-01: todo')
      test.skipIf(true)('FM-CND-01: false condition', () => {})
      test.runIf(false)('FM-CND-02: false condition', () => {})
      describe.skip('FM-ANC-01: skipped suite', () => {
        describe('nested suite', () => { test('guard', () => {}) })
      })
      describe('FM-RUN-01: hook skips the body', () => {
        beforeEach(({ skip }) => skip())
        test('guard', () => {})
      })
      test('FM-RUN-02: body skips', ({ skip }) => skip())
      if (false) test('FM-REG-01: never registered', () => {})
      describe('other suite', () => {
        test('FM-LVE-01: direct title', () => {})
      })
      describe('FM-LVE-02: named nested suite', () => {
        describe('nested suite', () => { test('guard', () => {}) })
      })
    `)
    const results = await runGuards([file], fixture)
    for (const id of ['FM-OPT-01', 'FM-SKP-01', 'FM-TDO-01', 'FM-CND-01', 'FM-CND-02',
      'FM-ANC-01', 'FM-RUN-01', 'FM-RUN-02', 'FM-REG-01', 'FM-LVE-03']) {
      expect(() => requirePassingGuard(id, file, results)).toThrow(`${id} needs a passing guard`)
    }
    for (const id of ['FM-LVE-01', 'FM-LVE-02']) requirePassingGuard(id, file, results)
  } finally {
    rmSync(fixture, { recursive: true, force: true })
  }
})

const root = resolve(import.meta.dirname, '..')

// Keep the inventory independent of the evidence so a deleted or downgraded row fails.
const lastNumber = {
  IN: 15, CF: 10, HP: 15, US: 18, HS: 10, LN: 16, HO: 4, CH: 9, QU: 13, FS: 8,
  RV: 8, UI: 5, LI: 2, GH: 11, PM: 9, MC: 6, VM: 4, MI: 8, GT: 11, LK: 5, DW: 4,
}
const levelOne = new Set([
  'FM-HP-04', 'FM-US-01', 'FM-US-04', 'FM-US-05', 'FM-US-07', 'FM-US-08',
  'FM-LN-05', 'FM-LN-13', 'FM-QU-02', 'FM-FS-05', 'FM-GH-01', 'FM-PM-01',
  'FM-PM-02', 'FM-PM-03', 'FM-PM-04', 'FM-MC-03', 'FM-MI-01',
])

type Mode = { id: string, level: number, name: string, tests?: string[], reason?: string }

function testFile(path: string, canonical: (file: string) => string = realpathSync) {
  if (!/^(apps|packages|guard|scripts|test)\//.test(path) || path.includes('\\') || path.split('/').includes('..')) {
    throw new Error(`Test outside repository: ${path}`)
  }
  const file = canonical(resolve(root, path))
  if (!file.startsWith(root + sep)) throw new Error(`Test outside repository: ${path}`)
  if (file !== resolve(root, path) || !/\.(test|spec)\.ts$/.test(path) || file === import.meta.filename) {
    throw new Error(`Expected a repository test file: ${path}`)
  }
  return file
}

type GuardRun = {
  testResults: {
    name: string
    assertionResults: { status: string, title: string, ancestorTitles: string[] }[]
  }[]
}

async function runGuards(files: string[], cwd = root): Promise<GuardRun> {
  const cli = fileURLToPath(new URL('./vitest.mjs', import.meta.resolve('vitest/package.json')))
  const scratch = mkdtempSync(join(tmpdir(), 'positronic-guard-results-'))
  const output = join(scratch, 'vitest.json')
  try {
    await promisify(execFile)(process.execPath, [
      cli, 'run', '--no-allowOnly', '--reporter=default', '--reporter=json',
      `--outputFile.json=${output}`, ...files,
    ], { cwd, timeout: 120_000 })
    return JSON.parse(readFileSync(output, 'utf8'))
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr
    throw new Error(`Could not run level-1 guards${stderr ? `:\n${stderr}` : ''}`, { cause: error })
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

function requirePassingGuard(id: string, file: string, { testResults }: GuardRun) {
  const named = new RegExp(`^${id}\\b`)
  const found = testResults.some(result => result.name === file &&
    result.assertionResults.some(test => test.status === 'passed' &&
      [test.title, ...test.ancestorTitles].some(title => named.test(title))))
  if (!found) throw new Error(`${id} needs a passing guard in ${relative(root, file)}`)
}

// Resolve local bindings without loading dependencies or executing level-2 files.
function hasTestDeclaration(file: string) {
  const program = ts.createProgram([file], { noLib: true, noResolve: true, types: [] })
  const source = program.getSourceFile(file)
  if (!source) return false
  const checker = program.getTypeChecker()

  function visit(node: ts.Node): boolean {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const declaration = checker.getSymbolAtLocation(node.expression)?.declarations?.[0]
      if (declaration && ts.isImportSpecifier(declaration)) {
        const { name, propertyName, parent } = declaration
        const clause = parent.parent
        const module = clause.parent.moduleSpecifier
        const imported = (propertyName ?? name).text
        if (!clause.isTypeOnly && !declaration.isTypeOnly &&
          ts.isStringLiteral(module) && module.text === 'vitest' &&
          (imported === 'it' || imported === 'test')) return true
      }
    }
    return ts.forEachChild(node, visit) ?? false
  }

  return visit(source)
}

function coverage({ id, level, name, tests, reason }: Mode) {
  if (!name.trim()) throw new Error(`${id} needs a short name`)
  if (tests !== undefined && !Array.isArray(tests)) throw new Error(`${id} needs a list of test paths`)
  if (tests?.length) {
    if (reason !== undefined) throw new Error(`${id} has both tests and a reason`)
    for (const path of tests) {
      const file = testFile(path)
      if (level !== 1 && !hasTestDeclaration(file)) {
        throw new Error(`No test declaration found in ${path}`)
      }
    }
    return 'proved'
  }
  if (level === 1) throw new Error(`${id} requires a test`)
  if (reason === 'open') return 'open'
  if (typeof reason !== 'string' || !/^(Checked by |Unbuilt: |Unreachable: )\S/.test(reason)) {
    throw new Error(`${id} needs a test or a reason`)
  }
  return 'excused'
}

it('accounts for every failure mode exactly once at its catalog level', { timeout: 130_000 }, async () => {
  const modes: Mode[] = JSON.parse(readFileSync(new URL('./index.json', import.meta.url), 'utf8'))
  const expected = Object.entries(lastNumber).flatMap(([group, count]) =>
    Array.from({ length: count }, (_, i) => `FM-${group}-${String(i + 1).padStart(2, '0')}`))
  expect(modes.map(mode => mode.id).sort()).toEqual(expected.sort())

  const counts = { proved: 0, excused: 0, open: 0 }
  for (const mode of modes) {
    expect(mode.level, mode.id).toBe(levelOne.has(mode.id) ? 1 : 2)
    counts[coverage(mode)]++
  }
  const guards = modes.filter(mode => mode.level === 1)
  const files = [...new Set(guards.flatMap(mode => (mode.tests ?? []).map(path => testFile(path))))]
  const results = await runGuards(files)
  for (const { id, tests } of guards) {
    for (const path of tests ?? []) requirePassingGuard(id, resolve(root, path), results)
  }
  process.stdout.write(`Failure modes: ${modes.length} total, ${counts.proved} proved, ${counts.excused} excused, ${counts.open} open\n`)
})
