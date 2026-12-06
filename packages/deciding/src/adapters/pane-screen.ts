/**
 * **What a harness pane is showing**, ported from `readScreen` in
 * assistant-core's `packages/harness/src/pane-block.ts`.
 *
 * Read from the bottom up: the newest thing on the screen is the lowest, so the
 * first line recognised decides. A numbered list is a `choice` only when it is
 * live — a caret on its selected row or a dialog hint under it — because a turn
 * that ends on its own numbered summary is not a question. A screen with
 * nothing on it to answer is `ready`; an empty one is `unreadable`.
 *
 * Each harness passes the markers it paints. The reader knows none of them.
 */

import type { AdapterReadiness } from '../integration-adapter.js'

export type PaneMarkers = {
  /** A refusal the agent routes around itself, read across two rows. */
  readonly refusal?: RegExp
  /** A line saying the account is out of usage. */
  readonly usageLimit?: RegExp
  /** The retry time a usage-limit line names, as its first group. */
  readonly retryFace?: RegExp
  /** A numbered menu that is a choice whether or not it carries a caret. */
  readonly alwaysChoice?: RegExp
}

/** A small number, a full stop, and something after it. */
const OPTION = /^\d{1,2}\.\s+\S/

/** Box rules, carets and result markers in front of a line's text. */
const LEADING = /^[│┃|╎┆┊⎿⏺❯›>\s]+/u

/** A caret in front of an option: the row a dialog has selected. */
const SELECTED = /^[│┃|╎┆┊\s]*[❯›]\s*\d{1,2}\.\s/u

/** The dialog verbs printed under options; a spinner's "esc to interrupt" is not one. */
const FOOTER = /\b(?:enter|esc|return)\s+to\s+(?:confirm|cancel|select)\b/i

/** How many rows under the lowest option the footer may sit. */
const FOOTER_ROWS = 4

/** How many rows a usage-limit line may wrap across on a narrow pane. */
const LIMIT_ROWS = 3

/** How far above the topmost option the question starts. */
const QUESTION_LINES = 6

const stripLeading = (line: string): string => line.replace(LEADING, '').trimEnd()

const isOption = (line: string | undefined): boolean => OPTION.test(stripLeading(line ?? ''))

/** Options in the list ending at `last`, allowing two unnumbered rows between them. */
const countOptions = (
  lines: readonly string[],
  last: number,
): { readonly options: number; readonly top: number } => {
  let options = 0
  let gap = 0
  let top = last
  for (let i = last; i >= 0 && gap <= 2; i -= 1) {
    if (isOption(lines[i])) {
      options += 1
      top = i
      gap = 0
    } else gap += 1
  }
  return { options, top }
}

const awaitsAnswer = (lines: readonly string[], top: number, last: number): boolean =>
  lines.slice(top, last + 1).some((line) => SELECTED.test(line)) ||
  lines.slice(last + 1, last + 1 + FOOTER_ROWS).some((line) => FOOTER.test(line))

const refusedAt = (lines: readonly string[], i: number, refusal: RegExp | undefined): boolean =>
  refusal !== undefined &&
  refusal.test(`${stripLeading(lines[i] ?? '')} ${stripLeading(lines[i + 1] ?? '')}`)

const choiceAt = (
  lines: readonly string[],
  i: number,
  markers: PaneMarkers,
): AdapterReadiness | 'not-a-choice' | 'not-live' => {
  const { options, top } = countOptions(lines, i)
  if (options < 2) return 'not-a-choice'
  const asked = lines.slice(Math.max(0, top - QUESTION_LINES), i + 1).join('\n')
  const menu = markers.alwaysChoice?.test(asked) ?? false
  return awaitsAnswer(lines, top, i) || menu ? { kind: 'choice', options } : 'not-live'
}

const limitAt = (lines: readonly string[], i: number, markers: PaneMarkers): AdapterReadiness => {
  const said = lines.slice(i, i + LIMIT_ROWS).map(stripLeading).join(' ')
  return { kind: 'usage-limit', retryFace: markers.retryFace?.exec(said)?.[1] ?? null }
}

/** The pane's readiness, read off its screen with one harness's markers. */
export const readPane = (text: string, markers: PaneMarkers): AdapterReadiness => {
  if (text.trim() === '') return { kind: 'unreadable', detail: 'the screen was empty' }
  const lines = text.split('\n')

  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (refusedAt(lines, i, markers.refusal)) return { kind: 'refusal' }
    if (isOption(lines[i])) {
      const choice = choiceAt(lines, i, markers)
      if (choice === 'not-a-choice') continue
      return choice === 'not-live' ? { kind: 'ready' } : choice
    }
    if (markers.usageLimit?.test(stripLeading(lines[i] ?? '')) === true) {
      return limitAt(lines, i, markers)
    }
  }
  return { kind: 'ready' }
}
