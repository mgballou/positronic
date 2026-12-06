/**
 * **FM-PM-03: a dialog appears in an unattended pane.**
 *
 * 13 September: a Codex pane sat all night on a model-switch dialog. The
 * catalog's test: raise a dialog in a pane at 3 AM, and expect it answered or
 * the row stopped within the backstop. Each case here runs the daemon's tick
 * over a fake Herdr showing a recorded screen: the screen reader in
 * `packages/deciding/src/screens` names it, and `observeTask` presses the
 * known answer or stops the row. Nobody is paged for it.
 */

import { afterEach, describe, expect, it } from 'vitest'

import { RECORDED_SCREENS } from '../../packages/deciding/src/adapter-kit/screens/index.js'
import { unattendedPane, type UnattendedPane } from '../support/unattended-pane.js'

const screen = (needle: string): string => {
  const found = RECORDED_SCREENS.find((fixture) => fixture.text.includes(needle))
  if (found === undefined) throw new Error(`no recorded screen holds ${JSON.stringify(needle)}`)
  return found.text
}

const CODEX_READY = screen('• Done reading the brief')
const CLAUDE_READY = screen('Done. What changed:')
const MODEL_SWITCH = screen('Keep current model')
const UPDATE_MENU = screen('Update available!')
const ASKS_A_PERSON = screen('How should I publish them?')
const TICK = 1_000

let row: UnattendedPane | undefined
afterEach(async () => {
  await row?.close()
  row = undefined
})

describe('FM-PM-03: a dialog in an unattended pane is handled within the backstop', () => {
  it('answers the 13 September model-switch dialog by keeping the model, on the tick that finds it', async () => {
    row = await unattendedPane('codex', CODEX_READY)
    await row.start()
    row.show(MODEL_SWITCH)
    await row.tick()

    expect(row.keys()).toEqual([['down', 'enter']])
    expect(row.log).toContainEqual(expect.objectContaining({
      kind: 'pane.screen_acted', action: 'keys', rule: 'codex/model-switch', keys: ['down', 'enter'], screen: MODEL_SWITCH,
    }))
    expect(row.state().running.map((running) => running.task.id)).toEqual([row.task.id])

    row.show(CODEX_READY)
    row.advance(TICK)
    await row.tick()
    expect(row.keys()).toHaveLength(1)
    expect(row.pages()).toEqual([])
  })

  it('stops the row on the next read when no rule answers the dialog, and keeps its screen', async () => {
    row = await unattendedPane('claude', CLAUDE_READY)
    await row.start()
    row.show(ASKS_A_PERSON)
    await row.tick()
    expect(row.kinds()).not.toContain('task.abandoned')

    row.advance(TICK)
    await row.tick()
    expect(row.log).toContainEqual(expect.objectContaining({
      kind: 'pane.screen_acted', action: 'stop', class: 'dialog', screen: ASKS_A_PERSON,
      why: expect.stringContaining('How should I publish them?'),
    }))
    expect(row.log).toContainEqual(expect.objectContaining({ kind: 'task.abandoned', task: row.task.id }))
    expect(row.state().running).toEqual([])
    expect(row.paneOpen()).toBe(false)
    expect(row.keys()).toEqual([])
    // Stopped two seconds in, long before the 20-minute idle span would have nudged it.
    expect(row.kinds()).not.toContain('task.nudged')
    expect(row.pages()).toEqual([])
  })

  it('stops the row when the answer it pressed did not clear the dialog', async () => {
    row = await unattendedPane('codex', CODEX_READY)
    await row.start()
    row.show(UPDATE_MENU)
    await row.tick()
    expect(row.keys()).toEqual([['down', 'down', 'enter']])

    row.advance(TICK)
    await row.tick()
    expect(row.keys()).toHaveLength(1)
    expect(row.log).toContainEqual(expect.objectContaining({
      kind: 'pane.screen_acted', action: 'stop', why: expect.stringContaining('did not clear it'),
    }))
    expect(row.state().running).toEqual([])
    expect(row.pages()).toEqual([])
  })

  it('(control) presses nothing and stops nothing on a ready pane', async () => {
    row = await unattendedPane('claude', CLAUDE_READY)
    await row.start()
    for (let i = 0; i < 3; i += 1) {
      row.advance(TICK)
      await row.tick()
    }
    expect(row.keys()).toEqual([])
    expect(row.kinds()).not.toContain('pane.screen_acted')
    expect(row.state().running.map((running) => running.task.id)).toEqual([row.task.id])
  })
})
