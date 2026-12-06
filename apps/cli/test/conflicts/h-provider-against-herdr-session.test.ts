/** A chat in each session uses the harness's normal home unless an integration selects another account. */

import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { checkAccounts } from '../../src/accounts.js'
import { rootVariables, startChat } from '../../src/chat.js'
import { twoInstances } from './instances.js'
import { accountLaneWithRoot } from '../account-lane-fixtures.js'

const envOf = (args: string[]): string[] =>
  args.flatMap((arg, i) => (args[i - 1] === '--env' ? [arg] : []))

describe('H: a chat pane uses the existing harness account', () => {
  it('does not redirect either instance to its generated config root', async () => {
    const two = await twoInstances()
    try {
      const created: Record<string, string[]> = {}
      for (const config of [two.nova, two.vega]) {
        const run = (_program: string, args: string[]): string => {
          if (args.includes('create')) created[config.name] = args
          return args.includes('create') ? '{"result":{"root_pane":{"pane_id":"w1:p1"}}}' : '{"result":{"agents":[]}}'
        }
        await startChat(config, run, async () => undefined)
      }

      const variable = rootVariables.codex
      expect(envOf(created['nova']!)).not.toContain(`${variable}=${two.nova.roots.codex}`)
      expect(envOf(created['vega']!)).not.toContain(`${variable}=${two.vega.roots.codex}`)
      expect(envOf(created['nova']!)).not.toContain(`${variable}=${two.vega.roots.codex}`)
    } finally { await two.close() }
  })

  it('names a config-root variable for every harness', () => {
    for (const variable of Object.values(rootVariables)) expect(variable).toMatch(/^[A-Z_]+$/)
    expect(Object.keys(rootVariables).sort()).toEqual(['claude', 'codex', 'copilot', 'cursor', 'opencode', 'pi'])
  })

  it('refuses two provider lanes that resolve to the same account', async () => {
    const two = await twoInstances()
    try {
      const root = join(two.home, 'shared-claude-account')
      await mkdir(root, { recursive: true })
      await writeFile(join(root, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'same-account' } }))
      const config = {
        ...two.nova,
        integrations: [
          { ...accountLaneWithRoot('personal', 'claude', 'personal', root), modelFamilies: [] },
          { ...accountLaneWithRoot('work', 'claude', 'work', root), modelFamilies: [] },
        ],
      }
      let failure = ''
      await checkAccounts(config, async (_name, _fix, check) => {
        try { await check() } catch (error) { failure = String(error) }
      })
      expect(failure).toContain('different accounts but resolve to one claude account')
    } finally { await two.close() }
  })
})
