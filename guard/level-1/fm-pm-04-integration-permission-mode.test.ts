import { describe, expect, it } from 'vitest'

import { PoolAgentConfig } from '../../packages/deciding/src/config.js'
import { argsFor } from '../../packages/deciding/src/task-agent.js'

describe('FM-PM-04: a Claude pool starts with its explicit permission mode and settings', () => {
  it('rejects bypass mode and passes the configured safe mode and allowlist to Claude', () => {
    expect(PoolAgentConfig.safeParse({ permissionMode: 'bypassPermissions' }).success).toBe(false)
    expect(PoolAgentConfig.safeParse({ permissionMode: 'dontAsk', settings: '/tmp/allowlist.json' }).success).toBe(true)
    expect(argsFor('claude', {}, undefined, { permissionMode: 'dontAsk', settings: '/tmp/allowlist.json' })).toEqual([
      '--permission-mode',
      'dontAsk',
      '--settings',
      '/tmp/allowlist.json',
    ])
  })

  it.todo('verifies the configured mode, allowlist and trust entries on a live integration pane; harness seam')
})
