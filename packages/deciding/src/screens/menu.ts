/**
 * **A numbered menu, read off the lowest rows of a screen.** Rows are matched
 * the way `pane-screen.ts` matches them (a caret marks the selected row; box
 * rules and carets lead a row), so a menu this reads is a menu the adapter
 * read as live.
 */

export type MenuRow = { readonly number: number; readonly label: string; readonly selected: boolean }

export type Menu = {
  readonly question: string | null
  /** Every row above the options, back to the menu before it, in one line. */
  readonly asked: string
  /** The same rows, as the screen has them. */
  readonly above: string
  readonly rows: readonly MenuRow[]
  /** This menu's rows from its question down, and nothing of an earlier menu. */
  readonly block: string
}

/** Rows of the screen the readers look at; a dialog sits under the last of them. */
export const LOWEST_ROWS = 16

/** How many unnumbered rows may sit between two options of one menu. */
const GAP = 2

const ROW = /^[│┃|╎┆┊\s]*([❯›])?\s*(\d{1,2})\.\s+(.*?)[│┃|\s]*$/u
const BOX = /^[│┃|╎┆┊╭╰┌└\s]+|[│┃|╮╯┐┘─\s]+$/gu

/** The lowest non-blank rows of a screen, joined. */
export const lowestRows = (text: string): string =>
  text
    .split('\n')
    .filter((line) => line.trim() !== '')
    .slice(-LOWEST_ROWS)
    .join('\n')

const rowOf = (line: string): MenuRow | null => {
  const found = ROW.exec(line)
  return found === null
    ? null
    : { number: Number(found[2]), label: found[3] ?? '', selected: found[1] !== undefined }
}

/**
 * The lowest menu on the screen, or `null` when no numbered row is there. Its
 * numbers run up to 1 and stop there, so a menu above it is never merged in;
 * numbers out of order or two carets make it `null`, since a mixed menu has no
 * one answer.
 */
export const menuOf = (text: string): Menu | null => {
  const lines = lowestRows(text).split('\n')
  const rows: MenuRow[] = []
  let top = -1
  let gap = 0
  for (let i = lines.length - 1; i >= 0 && gap <= GAP; i -= 1) {
    const row = rowOf(lines[i] ?? '')
    if (row === null) {
      gap += 1
      continue
    }
    const below = rows[0]
    if (below !== undefined && row.number !== below.number - 1) return null
    rows.unshift(row)
    top = i
    gap = 0
    if (row.number === 1) break
  }
  if (top < 0 || rows.filter((row) => row.selected).length > 1) return null
  let start = top
  while (start > 0 && rowOf(lines[start - 1] ?? '') === null) start -= 1
  const above = lines.slice(start, top).map((line) => line.replace(BOX, '')).filter((line) => line !== '')
  return { question: above.at(-1) ?? null, asked: above.join(' '), above: lines.slice(start, top).join('\n'), rows, block: lines.slice(start).join('\n') }
}

/**
 * The keys that move the caret to the row whose label matches, then press
 * Enter. `null` when no row is selected or none matches: a guess at a menu
 * could confirm the wrong option.
 */
export const keysToChoose = (text: string, label: RegExp): readonly string[] | null => {
  const menu = menuOf(text)
  if (menu === null) return null
  const from = menu.rows.findIndex((row) => row.selected)
  const to = menu.rows.findIndex((row) => label.test(row.label))
  if (from < 0 || to < 0) return null
  const moves = Array.from({ length: Math.abs(to - from) }, () => (to > from ? 'down' : 'up'))
  return [...moves, 'enter']
}
