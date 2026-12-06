/**
 * Conflict row K: herdr session against instance. A helper opens only in its
 * own instance's session (proposal 007, row K). The entry-point proofs live in
 * apps/daemon/test/conflicts: k-herdr-session-entry.test.ts runs two daemons and
 * two CLI handoffs (task panes, not helpers: no helper caller exists yet) for two instances on one machine against a fake `herdr`, and
 * k-herdr-session-against-instance.test.ts shows the daemon refuses a config
 * with no session before it invokes Herdr. This file pins the runtime boundary
 * those callers share.
 */

import { describe, expect, it } from 'vitest'

import { herdrSession, runHerdr } from '../../src/herdr-session.js'
import { sendRoutedPrompt } from '../../../../apps/daemon/src/helper-start.js'
import { questions } from '../../../../apps/cli/src/install-config.js'

describe('K: a helper opens in its own instance session', () => {
  it('K: the helper caller launches with the instance-bound Herdr session', async () => {
    const calls: { program: string; args: string[] }[] = []
    const run = (program: string, args: string[]): string => {
      calls.push({ program, args })
      if (args[2] === 'agent' && args[3] === 'get') {
        return JSON.stringify({ result: { agent: { agent_status: 'working' } } })
      }
      if (args[2] === 'agent' && args[3] === 'list') return JSON.stringify({ result: { agents: [] } })
      if (args[2] === 'workspace' && args[3] === 'create') {
        return JSON.stringify({ result: { workspace: { workspace_id: 'helper-workspace' }, root_pane: { pane_id: 'helper-pane' } } })
      }
      return '{}'
    }
    const answers = ['nova', '/tmp/nova', 'codex', '', '']
    const config = { ...(await questions(async () => answers.shift() ?? '', '/tmp')), session: 'nova-sess' }

    await sendRoutedPrompt({ config, run, prompt: 'recover-unknown-state', body: 'Help', task: null })

    expect(calls.length).toBeGreaterThan(0)
    expect(calls.every((call) => call.args.slice(0, 2).join(':') === '--session:nova-sess')).toBe(true)
    expect(calls.some((call) => call.args[2] === 'agent' && call.args[3] === 'start')).toBe(true)
  })

  it('K: every runHerdr call names its own instance session first', () => {
    const calls: { program: string; args: string[] }[] = []
    const run = (program: string, args: string[]): string => {
      calls.push({ program, args })
      return '{}'
    }
    const nova = herdrSession({ session: 'nova-sess' })
    const sol = herdrSession({ session: 'sol-sess' })

    runHerdr(run, nova, 'workspace', 'create', '--label', 'nova-helper')
    runHerdr(run, sol, 'workspace', 'create', '--label', 'sol-helper')
    runHerdr(run, nova, 'agent', 'start', 'nova-helper')
    runHerdr(run, sol, 'pane', 'list')

    expect(calls.map((call) => call.args.slice(0, 2))).toEqual([
      ['--session', 'nova-sess'], ['--session', 'sol-sess'], ['--session', 'nova-sess'], ['--session', 'sol-sess'],
    ])
    expect(calls.filter((call) => call.args.includes('nova-helper')).every((call) => call.args[1] === 'nova-sess')).toBe(true)
    expect(calls.filter((call) => call.args.includes('sol-helper')).every((call) => call.args[1] === 'sol-sess')).toBe(true)
  })

  it('K: refuses an instance session that would fall back to the default session', () => {
    expect(() => herdrSession({ session: '' })).toThrow('Invalid herdr session')
    expect(() => herdrSession({ session: '--session' })).toThrow('Invalid herdr session')
  })
})
