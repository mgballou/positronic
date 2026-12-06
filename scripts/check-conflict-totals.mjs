import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const scratch = mkdtempSync(join(tmpdir(), 'positronic-conflict-totals-'))
const reportPath = join(scratch, 'vitest.json')
const serialReportPath = join(scratch, 'vitest-live.json')
const conflictDirs = [
  'packages/runtime/test/conflicts',
  'packages/locks/test/conflicts',
  'packages/deciding/test/conflicts',
  'apps/cli/test/conflicts',
  'apps/daemon/test/conflicts',
]

try {
  const vitest = spawnSync(process.execPath, [
    join(root, 'node_modules/vitest/vitest.mjs'),
    'run', '--config', join(root, 'vitest.conflicts.config.ts'), '--reporter=json', `--outputFile=${reportPath}`, ...conflictDirs,
  ], { cwd: root, encoding: 'utf8', timeout: 300_000, maxBuffer: 8 * 1024 * 1024 })
  if (vitest.error || vitest.status !== 0) {
    throw new Error(`Conflict guard Vitest run failed (${vitest.status ?? 'no exit code'})`)
  }

  const liveTiming = spawnSync(process.execPath, [
    join(root, 'node_modules/vitest/vitest.mjs'),
    'run', '--config', join(root, 'vitest.live.config.ts'), '--reporter=json',
    `--outputFile=${serialReportPath}`, 'apps/daemon/test/conflicts/a-lane-against-lane.test.ts',
  ], { cwd: root, encoding: 'utf8', timeout: 300_000, maxBuffer: 8 * 1024 * 1024 })
  if (liveTiming.error || liveTiming.status !== 0) {
    throw new Error(`Serial live timing conflict test failed (${liveTiming.status ?? 'no exit code'})`)
  }

  const results = JSON.parse(readFileSync(reportPath, 'utf8'))
  const serialResults = JSON.parse(readFileSync(serialReportPath, 'utf8'))
  const markdown = readFileSync(join(root, 'guard/conflicts.md'), 'utf8')
  const rows = [...markdown.matchAll(/^\| [A-T] \|.*\| (pass|partial|todo) \|/gm)]
  const rowCounts = { pass: 0, partial: 0, todo: 0 }
  for (const [, state] of rows) rowCounts[state] += 1
  const totals = markdown.match(/^Rows: (\d+) pass, (\d+) partial, (\d+) todo\. Guard tests: (\d+) passing, (\d+) todo\.$/m)
  if (!totals || rows.length !== 20) throw new Error('Conflict guard table has no valid 20-row totals line')

  const expected = [
    rowCounts.pass,
    rowCounts.partial,
    rowCounts.todo,
    results.numPassedTests + serialResults.numPassedTests,
    results.numTodoTests + serialResults.numTodoTests,
  ]
  const documented = totals.slice(1).map(Number)
  if (documented.some((count, index) => count !== expected[index])) {
    throw new Error(`Conflict guard totals mismatch: documented ${documented.join('/')}; computed ${expected.join('/')}`)
  }
  process.stdout.write(`Conflict guard totals passed: ${expected[0]} pass, ${expected[1]} partial, ${expected[2]} todo rows; ${expected[3]} passing, ${expected[4]} todo tests.\n`)
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
