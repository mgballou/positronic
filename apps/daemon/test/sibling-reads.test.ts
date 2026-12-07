import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'

import { absPath, instant, runId } from '../../../packages/deciding/src/index.js'
import { FileEventLog } from '../../../packages/store/src/file-event-log.js'
import { questions, writeConfig } from '../../cli/src/install-config.js'
import { boot } from '../src/main.js'

afterEach(() => { vi.restoreAllMocks() })

/**
 * Each decision weighs the capacity every sibling run still holds. Reading every sibling's whole log
 * on each tick kept an idle daemon at a full core once a month of runs had gathered.
 */
it('reads a sibling run log again only after it changes', async () => {
  const NOW = new Date(2026, 11, 6, 23, 30).getTime()
  const root = await mkdtemp(join(tmpdir(), 'positronic-sibling-reads-'))
  try {
    const home = join(root, 'home'), folder = join(root, 'instance'), state = join(root, 'state')
    await Promise.all([mkdir(home), mkdir(folder)])
    const answers = ['nova', folder, 'codex', '', '']
    const written = await questions(async () => answers.shift()!, home)
    written.lanes.push({ name: 'night', at: '23:00', until: '08:00', on: true })
    await writeConfig(written)
    const env = { ...process.env, HOME: home, XDG_STATE_HOME: state }
    const daemon = {
      probeHarness: async () => {},
      sendPrompt: async () => {},
      reportBack: { resolver: { resolve: () => null }, deliver: async () => {} },
      now: () => NOW,
    }
    const sibling = await boot(['--config', folder, '--lane', 'night', '--run', 'sibling'], env, daemon)
    await sibling.close()
    const session = await boot(['--config', folder, '--lane', 'night', '--run', 'current'], env, daemon)
    try {
      const opens = vi.spyOn(FileEventLog, 'open')
      const siblingOpens = () => opens.mock.calls.filter(([, run]) => String(run) === 'sibling').length

      await session.nextDecision()
      await session.nextDecision()
      await session.nextDecision()
      expect(siblingOpens()).toBe(1)

      const log = await FileEventLog.open(absPath(join(state, 'positronic', 'nova')), runId('sibling'))
      await log.append({ at: instant(NOW), kind: 'daemon.fault_observed', operation: 'test', message: 'the sibling log grew' })
      await log.close()
      const before = siblingOpens()
      await session.nextDecision()
      expect(siblingOpens()).toBe(before + 1)
    } finally {
      await session.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
