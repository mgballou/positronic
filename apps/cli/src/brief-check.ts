import { dirname, resolve } from 'node:path'
import { checkBrief, collectSelfCheck, readGoal } from '@positronic/deciding'
import { readMetadata } from '@positronic/runtime'
import type { BriefCheckException } from '@positronic/deciding'
import type { Result } from './control.js'

export async function briefCheck(args: readonly string[]): Promise<Result> {
  if (args[0] === '--self-check') return selfCheck(args.slice(1))

  const [file, exceptionFlag, reason, ...extra] = args
  if (!file || extra.length || (exceptionFlag !== undefined && exceptionFlag !== '--subject-is-time')) {
    return {
      code: 2,
      stdout: '',
      stderr: 'usage: positronic brief check <file> [--subject-is-time <reason>]\n',
    }
  }

  let markdown: string
  try {
    const path = resolve(file)
    const content = await readMetadata([dirname(path)], path)
    if (content === null) throw new Error('file does not exist')
    markdown = content
  } catch (error) {
    return { code: 1, stdout: '', stderr: `Cannot read ${file}: ${String(error)}\n` }
  }

  const exception: BriefCheckException | undefined = exceptionFlag
    ? { kind: 'subject-is-time', ...(reason ? { reason } : {}) }
    : undefined
  const result = checkBrief(markdown, exception)
  if (!result.ok) {
    return {
      code: 1,
      stdout: '',
      stderr: result.refusals.map(({ line, column, term }) => `line ${line}: column ${column}: ${term}\n`).join(''),
    }
  }

  const acceptedException = result.exception
    ? ` (subject-is-time exception: ${result.exception.reason})`
    : ''
  const goal = readGoal(markdown)
  const details = goal.ok
    ? `Goal: ${goal.goal}\nIntended result: ${goal.intendedResult}\nCheck: ${goal.check}\n`
    : `Missing goal fields: ${goal.missing.join(', ')}\n`
  return { code: 0, stdout: `Brief check passed: ${file}${acceptedException}\n${details}`, stderr: '' }
}

async function selfCheck(args: readonly string[]): Promise<Result> {
  const [reportFile, briefFile, ...extra] = args
  if (!reportFile || !briefFile || extra.length > 0) {
    return {
      code: 2,
      stdout: '',
      stderr: 'usage: positronic brief check --self-check <report.json> <brief>\n',
    }
  }

  let reportText: string | undefined
  try {
    const path = resolve(reportFile)
    const content = await readMetadata([dirname(path)], path)
    reportText = content ?? undefined
  } catch (error) {
    return { code: 1, stdout: '', stderr: `Cannot read self-check report ${reportFile}: ${String(error)}\n` }
  }

  let markdown: string
  try {
    const path = resolve(briefFile)
    const content = await readMetadata([dirname(path)], path)
    if (content === null) throw new Error('file does not exist')
    markdown = content
  } catch (error) {
    return { code: 1, stdout: '', stderr: `Cannot read ${briefFile}: ${String(error)}\n` }
  }

  const result = collectSelfCheck({ task: briefFile, brief: markdown, report: reportText })
  if (result.verdict === 'answered') {
    return {
      code: 0,
      stdout: `Self-check passed: ${briefFile}\nVerdict: ${result.verdict}\nGoal: ${result.goal}\nIntended result: ${result.intendedResult}\nCheck: ${result.check}\nReport: ${JSON.stringify(result.report)}\n`,
      stderr: '',
    }
  }
  const diagnostic = result.verdict === 'malformed'
    ? 'Malformed self-check report'
    : result.verdict === 'no-goal'
      ? `Cannot self-check brief: missing ${result.issues.join(', ')}`
      : result.verdict === 'missing'
        ? 'Missing self-check report'
        : `Self-check failed: ${result.issues.join(', ')}`
  return {
    code: 1,
    stdout: `Verdict: ${result.verdict}\nIssues: ${result.issues.join(', ')}\n`,
    stderr: `${diagnostic}\n`,
  }
}
