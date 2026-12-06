/**
 * **FM-US-05: a pane hits a usage limit and waits on the limit menu.**
 *
 * 13 September: "the codex agent sat idle all nights waiting on an input that
 * never would come". The catalog's test: put a pane on the limit menu, move
 * the reset time past, and expect one resume and no page to the person. Each
 * case runs the daemon's tick over a fake Herdr showing a recorded limit
 * screen. The screen reader names Claude Code's `/rate-limit-options` menu, a
 * numbered choice to its adapter, as a limit; the daemon holds the row, then
 * closes the menu with Escape once the reset passes, and `decide` sends the
 * one `continue-after-limit` the hold owes.
 */

import { afterEach, describe, expect, it } from 'vitest'

import { RECORDED_SCREENS } from '../../packages/deciding/src/adapter-kit/screens/index.js'
import { promptFor, render } from '../../packages/deciding/src/prompt.js'
import { unattendedPane, type UnattendedPane } from '../support/unattended-pane.js'

const screen = (needle: string): string => {
  const found = RECORDED_SCREENS.find((fixture) => fixture.text.includes(needle))
  if (found === undefined) throw new Error(`no recorded screen holds ${JSON.stringify(needle)}`)
  return found.text
}

const CLAUDE_READY = screen('Done. What changed:')
const CLAUDE_LIMIT_MENU = screen('/rate-limit-options')
const CODEX_READY = screen('• Done reading the brief')
const CODEX_LIMIT = screen('try again at 5:10 AM')
const TICK = 1_000

let row: UnattendedPane | undefined
afterEach(async () => {
  await row?.close()
  row = undefined
})

const continued = (pane: UnattendedPane): readonly string[] => {
  const body = render(promptFor('continue-after-limit'), { task: String(pane.task.id), runId: 'night-run' }).body
  return pane.prompts().filter((prompt) => prompt.endsWith(body))
}

/** Move the clock past the hold the run wrote, as a reset passing does. */
const pastTheReset = (pane: UnattendedPane): void => {
  const hold = pane.state().limited?.at(-1)
  if (hold === undefined) throw new Error('the run wrote no usage-limit hold')
  pane.advance(Number(hold.until) - pane.now() + TICK)
}

describe('FM-US-05: an unattended pane does not wait at a usage-limit menu', () => {
  it('holds a Claude Code pane on the limit menu, then resumes it once: one Escape, one continue', async () => {
    row = await unattendedPane('claude', CLAUDE_READY)
    await row.start()
    row.show(CLAUDE_LIMIT_MENU)
    await row.tick()
    expect(row.log).toContainEqual(expect.objectContaining({ kind: 'task.limited', task: row.task.id, detail: CLAUDE_LIMIT_MENU }))
    row.advance(TICK)
    await row.tick()
    expect(row.keys()).toEqual([])
    expect(continued(row)).toEqual([])

    pastTheReset(row)
    await row.tick()
    expect(row.keys()).toEqual([['esc']])
    expect(row.log).toContainEqual(expect.objectContaining({
      kind: 'pane.screen_acted', action: 'resume', rule: 'claude-code/usage-limit-menu', keys: ['esc'],
    }))
    expect(continued(row)).toHaveLength(1)

    row.show(CLAUDE_READY)
    row.advance(TICK)
    await row.tick()
    expect(row.keys()).toHaveLength(1)
    expect(continued(row)).toHaveLength(1)
    expect(row.state().running.map((running) => running.task.id)).toEqual([row.task.id])
    expect(row.pages()).toEqual([])
  })

  it('holds a Codex pane at its limit line, then sends the one continue and no key', async () => {
    row = await unattendedPane('codex', CODEX_READY)
    await row.start()
    row.show(CODEX_LIMIT)
    await row.tick()
    expect(row.log).toContainEqual(expect.objectContaining({ kind: 'task.limited', task: row.task.id }))

    pastTheReset(row)
    await row.tick()
    expect(continued(row)).toHaveLength(1)
    expect(row.keys()).toEqual([])

    row.show(CODEX_READY)
    row.advance(TICK)
    await row.tick()
    expect(continued(row)).toHaveLength(1)
    expect(row.pages()).toEqual([])
  })

  it('(control) sends nothing while the reset is still ahead', async () => {
    row = await unattendedPane('claude', CLAUDE_READY)
    await row.start()
    row.show(CLAUDE_LIMIT_MENU)
    for (let i = 0; i < 3; i += 1) {
      await row.tick()
      row.advance(60_000)
    }
    expect(row.keys()).toEqual([])
    expect(continued(row)).toEqual([])
    expect(row.kinds().filter((kind) => kind === 'task.limited')).toHaveLength(1)
  })
})
