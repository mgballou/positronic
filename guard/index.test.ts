import { readFileSync, realpathSync } from 'node:fs'
import { resolve, sep } from 'node:path'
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

it('rejects absolute paths, traversal and links outside the repository', () => {
  for (const path of ['/other.test.ts', '../other.test.ts', 'guard/../../other.test.ts']) {
    expect(() => coverage({ ...second, tests: [path] })).toThrow(/outside/)
  }
  expect(() => testFile('guard/link.test.ts', () => resolve(root, '../other.test.ts'))).toThrow(/outside/)
})

it('requires the level-1 guard to name its mode', () => {
  expect(() => coverage({ ...first, tests: ['guard/level-1/fm-mc-03-disk-fills.test.ts'] })).toThrow(/FM-PM-01/)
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
  const source = readFileSync(file, 'utf8')
  if (!/^\s*(it|test)\(/m.test(source)) throw new Error(`No active test found in ${path}`)
  return source
}

function coverage({ id, level, name, tests, reason }: Mode) {
  if (!name.trim()) throw new Error(`${id} needs a short name`)
  if (tests !== undefined && !Array.isArray(tests)) throw new Error(`${id} needs a list of test paths`)
  if (tests?.length) {
    if (reason !== undefined) throw new Error(`${id} has both tests and a reason`)
    for (const path of tests) {
      const source = testFile(path)
      if (level === 1 && !new RegExp(`^\\s*(describe|it|test)\\(['"]${id}\\b`, 'm').test(source)) {
        throw new Error(`${id} must be named in ${path}`)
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

it('accounts for every failure mode exactly once at its catalog level', () => {
  const modes: Mode[] = JSON.parse(readFileSync(new URL('./index.json', import.meta.url), 'utf8'))
  const expected = Object.entries(lastNumber).flatMap(([group, count]) =>
    Array.from({ length: count }, (_, i) => `FM-${group}-${String(i + 1).padStart(2, '0')}`))
  expect(modes.map(mode => mode.id).sort()).toEqual(expected.sort())

  const counts = { proved: 0, excused: 0, open: 0 }
  for (const mode of modes) {
    expect(mode.level, mode.id).toBe(levelOne.has(mode.id) ? 1 : 2)
    counts[coverage(mode)]++
  }
  process.stdout.write(`Failure modes: ${modes.length} total, ${counts.proved} proved, ${counts.excused} excused, ${counts.open} open\n`)
})
