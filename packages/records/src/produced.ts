import type { Check, Produced, Sentinel } from './schema.js'

export type ProducedOutputProblem =
  | { readonly kind: 'undeclared-output'; readonly path: string }
  | { readonly kind: 'missing-output'; readonly path: string }

const imageFile = /\.(?:png|jpe?g|webp|gif)$/i

function outputKind(path: string): 'film' | 'screenshot' | null {
  if (/\.mp4$/i.test(path)) return 'film'
  if (imageFile.test(path) && /(?:verification|screenshot)/i.test(path)) return 'screenshot'
  return null
}

function declaredAt(sentinel: Sentinel, path: string, kind: Produced['kind']): boolean {
  return sentinel.produced.some((item) => item.path === path && item.kind === kind)
}

/** Check the artifact files in one row's output against the row's sentinel. */
export function checkProducedOutput(
  outputFiles: readonly string[],
  sentinel: Sentinel,
): readonly ProducedOutputProblem[] {
  const problems: ProducedOutputProblem[] = []

  for (const path of outputFiles) {
    const kind = outputKind(path)
    if (kind !== null && !declaredAt(sentinel, path, kind)) {
      problems.push({ kind: 'undeclared-output', path })
    }
  }

  for (const item of sentinel.produced) {
    if (!outputFiles.includes(item.path)) {
      problems.push({ kind: 'missing-output', path: item.path })
    }
  }

  return problems
}

/** What a row's brief asks to be checked. `fullFlow` names a flow that must run, or is null. */
export type CheckRequirement = { readonly fullFlow: string | null }

/** Read an explicitly named end-to-end flow from a task brief. */
export function fullFlowRequirement(brief: string): string | null {
  const marker = brief.match(/^\s*Full flow:\s*(\S(?:.*\S)?)\s*$/im)
  return marker?.[1] ?? null
}

export type CheckProblem =
  | { readonly kind: 'missing-self-check' }
  | { readonly kind: 'missing-full-flow'; readonly name: string }
  | { readonly kind: 'failed-check'; readonly name: string }

const ranFlow = (checks: readonly Check[], name: string): boolean =>
  checks.some((check) => check.kind === 'full-flow' && check.name === name)

/**
 * Check a sentinel's recorded checks against its brief. A done sentinel needs
 * at least one self-check, the named full flow when the brief requires one,
 * and no failed check.
 */
export function checkSentinelChecks(
  sentinel: Sentinel,
  requirement: CheckRequirement,
): readonly CheckProblem[] {
  const checks = sentinel.checks ?? []
  const problems: CheckProblem[] = []

  if (!checks.some((check) => check.kind === 'self-check')) {
    problems.push({ kind: 'missing-self-check' })
  }
  if (requirement.fullFlow !== null && !ranFlow(checks, requirement.fullFlow)) {
    problems.push({ kind: 'missing-full-flow', name: requirement.fullFlow })
  }
  for (const check of checks) {
    if (check.result === 'failed') problems.push({ kind: 'failed-check', name: check.name })
  }

  return problems
}
