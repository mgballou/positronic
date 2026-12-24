import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { afterEach, describe, expect, it } from 'vitest'

const root = join(dirname(fileURLToPath(import.meta.url)), '../../..')
const bin = join(root, 'apps/cli/src/bin.ts')
const tsx = join(root, 'node_modules/.bin/tsx')
const exec = promisify(execFile)
const tempDirs: string[] = []

type Outcome = { code: number; stdout: string; stderr: string }

async function positronic(args: string[]): Promise<Outcome> {
  try {
    const { stdout, stderr } = await exec(tsx, [bin, 'findings', ...args], { cwd: root, encoding: 'utf8' })
    return { code: 0, stdout, stderr }
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string }
    return { code: failure.code ?? 1, stdout: failure.stdout ?? '', stderr: failure.stderr ?? '' }
  }
}

async function scratch(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'positronic-findings-'))
  tempDirs.push(directory)
  return directory
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

describe('positronic findings', () => {
  it('has an agent fix the high-confidence finding and leave the low-confidence one alone', async () => {
    const directory = await scratch()
    const parser = join(directory, 'parser.txt')
    const cache = join(directory, 'cache.txt')
    await Promise.all([writeFile(parser, 'broken\n'), writeFile(cache, 'maybe-racy\n')])
    const checkParser = `node -e "process.stdout.write(require('fs').readFileSync(process.argv[1],'utf8'))" ${parser}`
    const findings = [
      { claim: 'parser is broken', evidence: ['parser.txt says broken'], confidence: 'high', check: checkParser },
      { claim: 'cache may race', evidence: ['one odd log line'], confidence: 'low', check: null },
    ]
    const findingsPath = join(directory, 'findings.json')
    await writeFile(findingsPath, JSON.stringify(findings))

    // The agent asks the engine what it may change.
    const scope = await positronic(['scope', findingsPath])
    expect(scope.code).toBe(0)
    const decisions = scope.stdout.trim().split('\n').map((line) => /^(fix|report) #(\d+) /.exec(line))
    expect(decisions.map((match) => match?.[1])).toEqual(['fix', 'report'])

    // The agent changes only what the gate allows, runs the finding's check, and records the result.
    const entries = []
    for (const [index, finding] of findings.entries()) {
      if (decisions[index]?.[1] !== 'fix') {
        entries.push({ ...finding, applied: false, checkPassed: null, checkOutput: null })
        continue
      }
      await writeFile(parser, 'fixed\n')
      const ran = await exec('sh', ['-c', finding.check!], { encoding: 'utf8' })
      entries.push({ ...finding, applied: true, checkPassed: ran.stdout.trim() === 'fixed', checkOutput: ran.stdout })
    }
    const reportPath = join(directory, 'findings-report.json')
    await writeFile(reportPath, JSON.stringify(entries))

    const checked = await positronic(['check', reportPath])
    expect(checked.code).toBe(0)
    expect(checked.stdout).toContain('fixed #0 parser is broken')
    expect(checked.stdout).toContain('reported #1 cache may race')
    expect(await readFile(parser, 'utf8')).toBe('fixed\n')
    expect(await readFile(cache, 'utf8')).toBe('maybe-racy\n')
  }, 30_000)

  it('refuses a report where a low-confidence finding was changed', async () => {
    const directory = await scratch()
    const reportPath = join(directory, 'findings-report.json')
    await writeFile(reportPath, JSON.stringify([
      { claim: 'cache may race', evidence: [], confidence: 'low', check: null, applied: true, checkPassed: null, checkOutput: null },
    ]))

    const checked = await positronic(['check', reportPath])
    expect(checked.code).toBe(1)
    expect(checked.stdout).toContain('speculative-change #0 cache may race')
    expect(checked.stderr).toContain('Findings check failed')
  }, 30_000)

  it('refuses a high-confidence finding left unfixed and a fix without a passing check', async () => {
    const directory = await scratch()
    const reportPath = join(directory, 'findings-report.json')
    const base = { evidence: [], confidence: 'high', check: 'pnpm test' }
    await writeFile(reportPath, JSON.stringify([
      { ...base, claim: 'left alone', applied: false, checkPassed: null, checkOutput: null },
      { ...base, claim: 'changed but red', applied: true, checkPassed: false, checkOutput: '1 failed' },
    ]))

    const checked = await positronic(['check', reportPath])
    expect(checked.code).toBe(1)
    expect(checked.stdout).toContain('unfixed #0 left alone')
    expect(checked.stdout).toContain('unchecked-fix #1 changed but red')
  }, 30_000)

  it('refuses a malformed file and bad usage', async () => {
    const directory = await scratch()
    const path = join(directory, 'findings.json')
    await writeFile(path, JSON.stringify([{ claim: 'no confidence' }]))

    expect((await positronic(['scope', path])).stderr).toContain('Malformed finding #0')
    expect((await positronic(['check', path])).code).toBe(1)
    expect((await positronic(['check'])).code).toBe(2)
    expect((await positronic(['check', join(directory, 'absent.json')])).stderr).toContain('Cannot read')
  }, 30_000)
})

describe('positronic findings check with a baseline recorded by scope', () => {
  const claim = { claim: 'parser is broken', evidence: [], confidence: 'high', check: 'pnpm test' }
  const done = { applied: true, checkPassed: true, checkOutput: 'ok' }

  async function filed(files: string[] | undefined, edit: (parser: string) => Promise<void>) {
    const directory = await scratch()
    const parser = join(directory, 'parser.txt')
    await writeFile(parser, 'broken\n')
    const findingsPath = join(directory, 'findings.json')
    const reportPath = join(directory, 'findings-report.json')
    const baselinePath = join(directory, 'baseline.json')
    const named = files === undefined ? {} : { files: files.map((name) => join(directory, name)) }
    await writeFile(findingsPath, JSON.stringify([{ ...claim, ...named }]))
    expect((await positronic(['scope', findingsPath, '--baseline', baselinePath])).code).toBe(0)
    await edit(parser)
    await writeFile(reportPath, JSON.stringify([{ ...claim, ...named, ...done }]))
    return positronic(['check', reportPath, '--baseline', baselinePath])
  }

  it('refuses applied: true when the named file did not change', async () => {
    const checked = await filed(['parser.txt'], async () => undefined)
    expect(checked.code).toBe(1)
    expect(checked.stdout).toContain('unchanged-fix #0 parser is broken')
    expect(checked.stderr).toContain('Findings check failed')
  }, 30_000)

  it('refuses applied: true when the file is rewritten with the same bytes', async () => {
    const checked = await filed(['parser.txt'], (parser) => writeFile(parser, 'broken\n'))
    expect(checked.code).toBe(1)
    expect(checked.stdout).toContain('unchanged-fix #0')
  }, 30_000)

  it('accepts applied: true when the named file changed', async () => {
    const checked = await filed(['parser.txt'], (parser) => writeFile(parser, 'fixed\n'))
    expect(checked.code).toBe(0)
    expect(checked.stdout).toContain('fixed #0 parser is broken')
  }, 30_000)

  it('accepts a named file that did not exist when the finding was scoped and now does', async () => {
    const checked = await filed(['added.txt'], async () => undefined)
    expect(checked.stdout).toContain('unchanged-fix #0')
    const created = await filed(['added.txt'], (parser) => writeFile(join(dirname(parser), 'added.txt'), 'new\n'))
    expect(created.code).toBe(0)
  }, 30_000)

  it('refuses a fix that names no file, since nothing shows it changed anything', async () => {
    const checked = await filed(undefined, (parser) => writeFile(parser, 'fixed\n'))
    expect(checked.code).toBe(1)
    expect(checked.stdout).toContain('unverified-fix #0')
  }, 30_000)

  it('refuses a file the baseline never recorded and an unreadable baseline', async () => {
    const directory = await scratch()
    const parser = join(directory, 'parser.txt')
    await writeFile(parser, 'fixed\n')
    const reportPath = join(directory, 'findings-report.json')
    const baselinePath = join(directory, 'baseline.json')
    await writeFile(reportPath, JSON.stringify([{ ...claim, files: [parser], ...done }]))
    await writeFile(baselinePath, '{}')
    expect((await positronic(['check', reportPath, '--baseline', baselinePath])).stdout).toContain('unverified-fix #0')
    const missing = await positronic(['check', reportPath, '--baseline', join(directory, 'absent.json')])
    expect(missing.code).toBe(1)
    expect(missing.stderr).toContain('Cannot read baseline')
  }, 30_000)

  it('refuses a files field that is not a list of paths', async () => {
    const directory = await scratch()
    const path = join(directory, 'findings.json')
    await writeFile(path, JSON.stringify([{ ...claim, files: 'parser.txt' }]))
    const scoped = await positronic(['scope', path])
    expect(scoped.code).toBe(1)
    expect(scoped.stderr).toContain('Malformed finding #0')

    await writeFile(path, JSON.stringify([{ ...claim, files: 'parser.txt', applied: true, checkPassed: true, checkOutput: 'ok' }]))
    const checked = await positronic(['check', path])
    expect(checked.code).toBe(1)
    expect(checked.stderr).toContain('Malformed finding #0')
  }, 30_000)
})

const baselineClaim = { claim: 'parser is broken', evidence: [], confidence: 'high', check: 'pnpm test' }
const appliedReport = { applied: true, checkPassed: true, checkOutput: 'ok' }

describe('positronic findings baseline and file refusals', () => {
  it('refuses a baseline whose values are not null or 64-char hex', async () => {
    const directory = await scratch()
    const parser = join(directory, 'parser.txt')
    await writeFile(parser, 'broken\n')
    const reportPath = join(directory, 'findings-report.json')
    const baselinePath = join(directory, 'baseline.json')
    await writeFile(reportPath, JSON.stringify([{ ...baselineClaim, files: [parser], ...appliedReport }]))

    for (const badValue of ['not-a-hash', 'a'.repeat(63), 'g'.repeat(64), 123, {}]) {
      await writeFile(baselinePath, JSON.stringify({ [parser]: badValue }))
      const checked = await positronic(['check', reportPath, '--baseline', baselinePath])
      expect(checked.code).toBe(1)
      expect(checked.stderr).toContain('Cannot read baseline')
      expect(checked.stderr.trim().split('\n')).toHaveLength(1)
    }

    await writeFile(baselinePath, JSON.stringify({ [parser]: 'A'.repeat(64) }))
    expect((await positronic(['check', reportPath, '--baseline', baselinePath])).code).toBe(0)
  }, 30_000)

  it('sees an unchanged file as unchanged when its baseline hash is uppercase', async () => {
    const directory = await scratch()
    const parser = join(directory, 'parser.txt')
    await writeFile(parser, 'broken\n')
    const reportPath = join(directory, 'findings-report.json')
    const baselinePath = join(directory, 'baseline.json')
    await writeFile(reportPath, JSON.stringify([{ ...baselineClaim, files: [parser], ...appliedReport }]))
    const hash = createHash('sha256').update('broken\n').digest('hex')
    await writeFile(baselinePath, JSON.stringify({ [parser]: hash.toUpperCase() }))
    const checked = await positronic(['check', reportPath, '--baseline', baselinePath])
    expect(checked.code).toBe(1)
    expect(checked.stdout).toContain('unchanged-fix #0')
  }, 30_000)

  it('refuses a baseline that is not JSON in one line', async () => {
    const directory = await scratch()
    const reportPath = join(directory, 'findings-report.json')
    const baselinePath = join(directory, 'baseline.json')
    await writeFile(reportPath, JSON.stringify([{ ...baselineClaim, ...appliedReport }]))
    await writeFile(baselinePath, 'not\njson\n')
    const checked = await positronic(['check', reportPath, '--baseline', baselinePath])
    expect(checked.code).toBe(1)
    expect(checked.stderr).toContain('Cannot read baseline')
    expect(checked.stderr.trim().split('\n')).toHaveLength(1)
  }, 30_000)

  it('refuses an unreadable named file plainly without a stack trace', async () => {
    const directory = await scratch()
    const dirTarget = join(directory, 'subdir')
    await mkdir(dirTarget)
    const findingsPath = join(directory, 'findings.json')
    const reportPath = join(directory, 'findings-report.json')
    const baselinePath = join(directory, 'baseline.json')

    await writeFile(findingsPath, JSON.stringify([{ ...baselineClaim, files: [dirTarget] }]))
    const scoped = await positronic(['scope', findingsPath, '--baseline', baselinePath])
    expect(scoped.code).toBe(1)
    expect(scoped.stderr).toContain(`Cannot read ${dirTarget}`)
    expect(scoped.stderr.trim().split('\n')).toHaveLength(1)

    await writeFile(baselinePath, JSON.stringify({ [dirTarget]: null }))
    await writeFile(reportPath, JSON.stringify([{ ...baselineClaim, files: [dirTarget], ...appliedReport }]))
    const checkedDir = await positronic(['check', reportPath, '--baseline', baselinePath])
    expect(checkedDir.code).toBe(1)
    expect(checkedDir.stderr).toContain(`Cannot read ${dirTarget}`)
    expect(checkedDir.stderr.trim().split('\n')).toHaveLength(1)

    if (process.getuid?.() !== 0) {
      const locked = join(directory, 'locked.txt')
      await writeFile(locked, 'secret\n')
      await chmod(locked, 0o000)
      try {
        await writeFile(baselinePath, JSON.stringify({ [locked]: null }))
        await writeFile(reportPath, JSON.stringify([{ ...baselineClaim, files: [locked], ...appliedReport }]))
        const checkedLocked = await positronic(['check', reportPath, '--baseline', baselinePath])
        expect(checkedLocked.code).toBe(1)
        expect(checkedLocked.stderr).toContain(`Cannot read ${locked}`)
        expect(checkedLocked.stderr.trim().split('\n')).toHaveLength(1)
      } finally {
        await chmod(locked, 0o644)
      }
    }
  }, 30_000)
})

describe('positronic findings path display', () => {
  it.each([
    ['scope', null, 'Cannot read '],
    ['check', '[', 'Malformed findings file '],
    ['scope', '{}', 'Malformed findings file '],
    ['scope', '[null]', 'Malformed finding #0 in '],
    ['check', '[null]', 'Malformed finding #0 in '],
    ['check', JSON.stringify([{ ...baselineClaim, ...appliedReport, checkPassed: false }]), 'Findings check failed: '],
  ] as const)('escapes a findings path in %s with input %s', async (verb, content, prefix) => {
    const directory = await scratch()
    const path = join(directory, 'first\nsecond')
    const displayed = join(directory, 'first\\nsecond')
    if (content !== null) await writeFile(path, content)

    const result = await positronic([verb, path])
    expect(result.code).toBe(1)
    expect(result.stderr).toMatch(/^[^\r\n]+\n$/)
    expect(result.stderr.startsWith(prefix + displayed)).toBe(true)
  }, 30_000)

  it.each(['scope', 'check'])('escapes line breaks in an unreadable named path in %s', async (verb) => {
    const directory = await scratch()
    const target = join(directory, 'first\r\nsecond')
    const displayed = join(directory, 'first\\r\\nsecond')
    const findingsPath = join(directory, 'findings.json')
    const baselinePath = join(directory, 'baseline.json')
    await mkdir(target)
    await writeFile(findingsPath, JSON.stringify([{ ...baselineClaim, ...appliedReport, files: [target] }]))
    await writeFile(baselinePath, JSON.stringify({ [target]: null }))

    const result = await positronic([verb, findingsPath, '--baseline', baselinePath])
    expect(result.code).toBe(1)
    expect(result.stderr).toMatch(/^[^\r\n]+\n$/)
    expect(result.stderr.startsWith('Cannot read ' + displayed + ': ')).toBe(true)
  }, 30_000)

  it.each(['scope', 'check'])('escapes line breaks in a baseline path in %s', async (verb) => {
    const directory = await scratch()
    const baselinePath = join(directory, 'first\nsecond')
    const displayed = join(directory, 'first\\nsecond')
    const findingsPath = join(directory, 'findings.json')
    await writeFile(findingsPath, JSON.stringify([{ ...baselineClaim, ...appliedReport }]))
    if (verb === 'scope') await mkdir(baselinePath)
    else await writeFile(baselinePath, 'not\njson')

    const result = await positronic([verb, findingsPath, '--baseline', baselinePath])
    expect(result.code).toBe(1)
    expect(result.stderr).toMatch(/^[^\r\n]+\n$/)
    const action = verb === 'scope' ? 'write' : 'read'
    expect(result.stderr.startsWith('Cannot ' + action + ' baseline ' + displayed + ': ')).toBe(true)
  }, 30_000)
})
