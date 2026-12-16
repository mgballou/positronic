import { describe, expect, it } from 'vitest'

import { keysToChoose, menuOf } from '../../src/screens/menu.js'

const MENU = ['Pick one', '› 1. First', '  2. Second', '  3. Third'].join('\n')

describe('a numbered menu', () => {
  it('reads its question, rows and selected row', () => {
    expect(menuOf(MENU)).toEqual({
      question: 'Pick one',
      asked: 'Pick one',
      above: 'Pick one',
      rows: [
        { number: 1, label: 'First', selected: true },
        { number: 2, label: 'Second', selected: false },
        { number: 3, label: 'Third', selected: false },
      ],
      block: MENU,
    })
  })

  it('reads a menu drawn in a box', () => {
    const boxed = ['│ Do you trust the files in this folder? │', '│ ❯ 1. Yes, proceed   │', '│   2. No, exit       │'].join('\n')
    expect(menuOf(boxed)?.rows.map((row) => row.label)).toEqual(['Yes, proceed', 'No, exit'])
  })

  it('moves down to a later row and presses Enter', () => {
    expect(keysToChoose(MENU, /^Third$/)).toEqual(['down', 'down', 'enter'])
  })

  it('moves up from a later caret', () => {
    expect(keysToChoose(MENU.replace('› 1.', '  1.').replace('  3.', '› 3.'), /^First$/)).toEqual(['up', 'up', 'enter'])
  })

  it('reads only the lowest menu when an earlier one sits above its question', () => {
    const stacked = [MENU, 'Pick again', '› 1. Alpha', '  2. Beta'].join('\n')
    expect(menuOf(stacked)?.rows.map((row) => row.label)).toEqual(['Alpha', 'Beta'])
    expect(menuOf(stacked)?.question).toBe('Pick again')
    expect(keysToChoose(stacked, /^Third$/)).toBeNull()
  })

  it('reads no menu when its numbers do not run in order', () => {
    expect(menuOf(['Pick', '› 1. First', '  3. Third', '  2. Second'].join('\n'))).toBeNull()
  })

  it('presses nothing when no row has the caret or no row matches', () => {
    expect(keysToChoose(MENU.replace('›', ' '), /^Second$/)).toBeNull()
    expect(keysToChoose(MENU, /^Fourth$/)).toBeNull()
    expect(keysToChoose('no menu here', /x/)).toBeNull()
  })
})
