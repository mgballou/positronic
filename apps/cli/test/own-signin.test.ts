import { join } from 'node:path'
import { expect, test } from 'vitest'
import { absPath, costPerPoint, dollars, instant, mins, percent, runId, taskId, zone } from '../../../packages/deciding/src/index.js'
import { EMPTY_RUN_STATE } from '../../../packages/deciding/src/event.js'
import { decide } from '../../../packages/deciding/src/decide.js'
import { FileEventLog } from '../../../packages/store/src/file-event-log.js'
import { init } from '../src/install.js'
import { readCodexProjects } from '../../daemon/src/codex-trust-reader.js'
import { gateCodexTrust } from '../../daemon/src/codex-trust-reader.js'
import { installFixture } from './install-fixture.js'

const NOW = instant(1_787_461_650_000)

test('a fresh init trusts its Codex task row in the harness home', async () => {
  const fixture = await installFixture()
  const log = await FileEventLog.open(absPath(fixture.root), runId('fresh-init-codex-trust'))
  try {
    expect((await init([], fixture.ask(), fixture.home, fixture.run, fixture.pkg, '24.0.0', {})).code).toBe(0)
    const configFile = join(fixture.home, '.codex/config.toml')
    expect(await readCodexProjects(configFile)).toMatchObject(new Map([[fixture.folder, 'trusted']]))
    const task = {
      id: taskId('fresh-codex-row'), budget: dollars(5), minutes: mins(30), lock: null,
      cwd: absPath(fixture.folder), brief: 'fresh Codex row', agent: { kind: 'codex' as const },
    }
    const seed = {
      zone: zone('America/New_York'), rate: costPerPoint(0.39), ceiling: percent(85),
      deadline: instant(1_787_486_400_000), concurrency: 1, idleSpan: mins(20), refill: false, recapWait: mins(10),
    }
    const state = { ...EMPTY_RUN_STATE(seed), queue: [task], phase: 'dispatching' as const }
    expect(await gateCodexTrust({ state, log, folder: fixture.folder, configFile, now: NOW })).toBe(false)
    expect(decide(state, NOW).commands.map(command => command.kind === 'start-task' ? String(command.task) : '')).toContain('fresh-codex-row')
  } finally {
    await log.close()
    await fixture.close()
  }
})
