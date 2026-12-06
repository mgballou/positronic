import { describe, expect, it, vi } from 'vitest'

import { deliverReportBack, type ReportBackPaneResolver } from '../src/index.js'

describe('report-back delivery', () => {
  it('does not resolve or deliver when there is no return address', async () => {
    const resolve = vi.fn()
    const deliver = vi.fn()

    await expect(deliverReportBack(null, { resolve }, deliver)).resolves.toBe(false)
    expect(resolve).not.toHaveBeenCalled()
    expect(deliver).not.toHaveBeenCalled()
  })

  it('does not deliver when the role has no current pane', async () => {
    const resolve = vi.fn().mockResolvedValue(null)
    const deliver = vi.fn()

    await expect(
      deliverReportBack({ role: 'unknown-role', instance: 'instance-a' }, { resolve }, deliver),
    ).resolves.toBe(false)
    expect(resolve).toHaveBeenCalledWith('unknown-role', 'instance-a')
    expect(deliver).not.toHaveBeenCalled()
  })

  it('resolves the renamed chat pane for every report-back at delivery time', async () => {
    const address = { role: 'chat', instance: 'instance-a' }
    const reportBacks = ['first report', 'second report']
    let currentChatPane = 'chat-pane-before-rename'
    const resolutions: Array<[string, string]> = []
    const delivered: Array<{ pane: string; report: string }> = []
    const resolver: ReportBackPaneResolver = {
      resolve(role, instance) {
        resolutions.push([role, instance])
        return currentChatPane
      },
    }

    // The work records are created before this pane moves.
    currentChatPane = 'chat-pane-after-rename'
    for (const report of reportBacks) {
      await deliverReportBack(address, resolver, (pane) => {
        delivered.push({ pane, report })
      })
    }

    expect(resolutions).toEqual([
      ['chat', 'instance-a'],
      ['chat', 'instance-a'],
    ])
    expect(delivered).toEqual([
      { pane: 'chat-pane-after-rename', report: 'first report' },
      { pane: 'chat-pane-after-rename', report: 'second report' },
    ])
  })
})
