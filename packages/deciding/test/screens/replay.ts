import { RECORDED_SCREENS, type GuardedMode, type ScreenFixture } from '../../src/adapter-kit/screens/index.js'
import { menuOf } from '../../src/screens/menu.js'
import { actOnScreen, classifyScreen, type ClassifiedScreen, type ScreenAction } from '../../src/screens/index.js'

export const read = (fixture: ScreenFixture): { screen: ClassifiedScreen; action: ScreenAction } => {
  const screen = classifyScreen(fixture.harness, fixture.text)
  return { screen, action: actOnScreen(screen, fixture.context) }
}

export const guarding = (mode: GuardedMode): readonly ScreenFixture[] => {
  const found = RECORDED_SCREENS.filter((fixture) => fixture.guards.includes(mode))
  if (found.length === 0) throw new Error(`no recorded screen guards ${mode}`)
  return found
}

/** The label a person would confirm if they pressed these keys at this menu. */
export const confirmedBy = (text: string, keys: readonly string[]): string | null => {
  const rows = menuOf(text)?.rows ?? []
  let at = rows.findIndex((row) => row.selected)
  for (const key of keys) {
    if (key === 'down') at += 1
    else if (key === 'up') at -= 1
    else if (key === 'enter') return rows[at]?.label ?? null
    else return null
  }
  return null
}
