import { createHash } from 'node:crypto'
import { dirname, resolve } from 'node:path'
import { checkFindingReport, isFindingReportEntry, scopeFinding } from '@positronic/deciding'
import type { Finding, FindingReportEntry } from '@positronic/deciding'
import { readBytes, readMetadata, readText, replaceFile } from '@positronic/runtime'
import type { Result } from './control.js'

const usage = 'usage: positronic findings <scope|check> <findings.json> [--baseline <file>]\n'

const displayPath = (path: string): string => path.replaceAll('\r', '\\r').replaceAll('\n', '\\n')
const displayError = (error: unknown): string => String(error).replace(/\s+/g, ' ').trim()

/** A finding may name the files its fix changes. Paths resolve against the working directory. */
type Named = { files?: readonly string[] }
/** File path to SHA-256 hex, or null when the file did not exist. */
type Baseline = Record<string, string | null>

export async function findingsCommand(args: readonly string[]): Promise<Result> {
  const [verb, file, ...extra] = args
  const flag = extra[0] === '--baseline' && extra.length === 2 && extra[1] ? extra[1] : null
  if ((verb !== 'scope' && verb !== 'check') || !file || (extra.length > 0 && flag === null)) {
    return { code: 2, stdout: '', stderr: usage }
  }

  let raw: string | null
  try {
    const path = resolve(file)
    raw = await readMetadata([dirname(path)], path)
    if (raw === null) throw new Error('file does not exist')
  } catch (error) {
    return { code: 1, stdout: '', stderr: `Cannot read ${displayPath(file)}: ${displayError(error)}\n` }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw) as unknown
  } catch {
    return { code: 1, stdout: '', stderr: `Malformed findings file ${displayPath(file)}: not JSON\n` }
  }
  if (!Array.isArray(parsed)) {
    return { code: 1, stdout: '', stderr: `Malformed findings file ${displayPath(file)}: expected a JSON array\n` }
  }

  return verb === 'scope'
    ? scope(parsed as unknown[], file, flag)
    : check(parsed as unknown[], file, flag)
}

const hasFiles = (value: unknown): boolean => {
  const files = (value as Named).files
  return files === undefined || (Array.isArray(files) && files.every((path) => typeof path === 'string' && path !== ''))
}

const filesOf = (value: unknown): string[] => ((value as Named).files ?? []).map((path) => resolve(path))

const sha256Hex = /^[0-9a-f]{64}$/i
const isBaselineValue = (value: unknown): value is string | null =>
  value === null || (typeof value === 'string' && sha256Hex.test(value))

class UnreadableFileError extends Error {
  constructor(readonly path: string, cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause))
  }
}

const unreadableResult = (error: UnreadableFileError): Result => ({
  code: 1,
  stdout: '',
  stderr: `Cannot read ${displayPath(error.path)}: ${displayError(error.message)}\n`,
})

async function hashOf(path: string): Promise<string | null> {
  try {
    const bytes = await readBytes(path)
    return bytes === null ? null : createHash('sha256').update(bytes).digest('hex')
  } catch (error) {
    throw new UnreadableFileError(path, error)
  }
}

const isFinding = (value: unknown): value is Finding =>
  isFindingReportEntry({ applied: false, checkPassed: null, checkOutput: null, ...(value as object) })

async function scope(items: readonly unknown[], file: string, baselinePath: string | null): Promise<Result> {
  const bad = items.findIndex((item) => typeof item !== 'object' || item === null || !isFinding(item) || !hasFiles(item))
  if (bad >= 0) return { code: 1, stdout: '', stderr: `Malformed finding #${bad} in ${displayPath(file)}\n` }

  // The agent has not acted yet. Record each named file's hash now so `check` can see what changed.
  if (baselinePath !== null) {
    const baseline: Baseline = {}
    try {
      for (const path of items.flatMap(filesOf)) baseline[path] = await hashOf(path)
    } catch (error) {
      if (error instanceof UnreadableFileError) return unreadableResult(error)
      throw error
    }
    try {
      await replaceFile(resolve(baselinePath), `${JSON.stringify(baseline, null, 2)}\n`)
    } catch (error) {
      return { code: 1, stdout: '', stderr: `Cannot write baseline ${displayPath(baselinePath)}: ${displayError(error)}\n` }
    }
  }

  const lines = (items as Finding[]).map((finding, index) => {
    const decided = scopeFinding(finding)
    return decided.kind === 'fix'
      ? `fix #${index} ${finding.claim} -- check: ${decided.check}`
      : `report #${index} ${finding.claim} -- ${decided.reason}; change nothing`
  })
  return { code: 0, stdout: `${lines.join('\n')}${lines.length ? '\n' : ''}`, stderr: '' }
}

/**
 * With a baseline, a fix must have changed a file it names. The agent's own `applied` and `checkPassed`
 * are claims; the hashes on disk are not. A fix that names no file cannot be shown, so it is refused too.
 */
async function check(items: readonly unknown[], file: string, baselinePath: string | null): Promise<Result> {
  const bad = items.findIndex((item) => !isFindingReportEntry(item) || !hasFiles(item))
  if (bad >= 0) return { code: 1, stdout: '', stderr: `Malformed finding #${bad} in ${displayPath(file)}\n` }

  let baseline: Baseline | null = null
  if (baselinePath !== null) {
    try {
      const text = await readText(resolve(baselinePath))
      if (text === null) throw new Error('file does not exist')
      const parsed = JSON.parse(text) as unknown
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('expected an object')
      if (!Object.values(parsed).every(isBaselineValue)) throw new Error('expected null or 64-char hex values')
      // `hashOf` writes lowercase, so compare in lowercase.
      baseline = Object.fromEntries(Object.entries(parsed as Baseline).map(([path, hash]) => [path, hash === null ? null : hash.toLowerCase()]))
    } catch (error) {
      return { code: 1, stdout: '', stderr: `Cannot read baseline ${displayPath(baselinePath)}: ${displayError(error)}\n` }
    }
  }

  const entries = items as FindingReportEntry[]
  const result = checkFindingReport(entries)
  const verdicts: { claim: string; verdict: string }[] = []
  try {
    for (const [index, { claim, verdict }] of result.verdicts.entries()) {
      verdicts.push({ claim, verdict: verdict === 'fixed' && baseline !== null ? await fileVerdict(entries[index]!, baseline) : verdict })
    }
  } catch (error) {
    if (error instanceof UnreadableFileError) return unreadableResult(error)
    throw error
  }

  const lines = verdicts.map(({ claim, verdict }, index) => `${verdict} #${index} ${claim}`)
  const body = `${lines.join('\n')}${lines.length ? '\n' : ''}`
  if (verdicts.every(({ verdict }) => verdict === 'fixed' || verdict === 'reported')) {
    return { code: 0, stdout: `Findings check passed: ${displayPath(file)}\n${body}`, stderr: '' }
  }
  return { code: 1, stdout: body, stderr: `Findings check failed: ${displayPath(file)}\n` }
}

async function fileVerdict(entry: FindingReportEntry, baseline: Baseline): Promise<string> {
  const paths = filesOf(entry)
  if (paths.length === 0) return 'unverified-fix'
  let changed = false
  for (const path of paths) {
    if (!Object.hasOwn(baseline, path)) return 'unverified-fix'
    if ((await hashOf(path)) !== baseline[path]) changed = true
  }
  return changed ? 'fixed' : 'unchanged-fix'
}
