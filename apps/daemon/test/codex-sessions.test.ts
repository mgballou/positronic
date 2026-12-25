import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, it } from 'vitest'

import { instant } from '../../../packages/deciding/src/index.js'
import { codexBudgetOf } from '../src/codex-budget.js'
import { codexSessionsReader } from '../src/codex-sessions.js'

it.each([true, false])('reads weekly usage from the newest session record (five-hour window: %s)', async (hasShortWindow) => {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-codex-sessions-'))
  const sessions = join(scratch, 'sessions', '2026', '11', '02')
  await mkdir(sessions, { recursive: true })
  try {
    await writeFile(join(sessions, 'rollout-new.jsonl'), JSON.stringify({
      timestamp: '2026-11-02T08:00:00.000Z',
      payload: {
        type: 'token_count',
        rate_limits: {
          primary: hasShortWindow ? { used_percent: 12, window_minutes: 300, resets_at: 1793611200 } : null,
          secondary: { used_percent: 99, window_minutes: 10080, resets_at: 1794216000 },
        },
      },
    }) + '\n')

    const print = await codexSessionsReader(join(scratch, 'sessions'))(instant(Date.UTC(2026, 10, 2, 8, 1)))
    expect(codexBudgetOf(print)).toEqual({
      percent: 99,
      baseWindow: 'week',
      readAt: instant(Date.UTC(2026, 10, 2, 8)),
      week: 99,
      weekResetsAt: instant(1794216000 * 1000),
    })
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
})

it('reports no Codex usage when the sessions directory has no readings', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-codex-sessions-empty-'))
  try {
    expect(await codexSessionsReader(join(scratch, 'missing'))(instant(1_000))).toEqual({ reading: null, readAt: null })
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
})
