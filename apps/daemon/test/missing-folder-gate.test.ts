import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { decide } from '../../../packages/deciding/src/decide.js'
import { EMPTY_RUN_STATE } from '../../../packages/deciding/src/event.js'
import type { RunSeed, RunState } from '../../../packages/deciding/src/event.js'
import { absPath, costPerPoint, dollars, instant, mins, percent, runId, taskId, zone } from '../../../packages/deciding/src/primitives.js'
import type { Task } from '../../../packages/deciding/src/queue.js'
import { FileEventLog } from '../../../packages/store/src/file-event-log.js'
import { gateCodexTrust } from '../src/codex-trust-reader.js'
import { gateFolderTrust } from '../src/folder-trust-gate.js'
import { gateMissingFolder } from '../src/missing-folder-gate.js'

const SEED: RunSeed = {
  zone: zone('America/New_York'),
  rate: costPerPoint(0.39),
  ceiling: percent(85),
  deadline: instant(1_787_486_400_000),
  concurrency: 1, // one seat: a held row that took it would starve the row behind
  idleSpan: mins(20),
  refill: false,
  recapWait: mins(10),
}
const NOW = instant(1_787_461_650_000)

let scratch: string
let folder: string
let present: string
let absent: string

beforeAll(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), 'positronic-missing-folder-')))
  folder = join(scratch, 'instance')
  present = join(scratch, 'trees', 'present')
  absent = join(scratch, 'trees', 'absent')
  mkdirSync(folder, { recursive: true })
  mkdirSync(present, { recursive: true })
})

afterAll(() => rmSync(scratch, { recursive: true, force: true }))

type AgentKind = 'claude' | 'codex' | 'cursor' | 'copilot' | 'opencode' | 'pi' | 'agy'

const row = (id: string, cwd: string, kind: AgentKind): Task => ({
  id: taskId(id), budget: dollars(5), minutes: mins(30), lock: null, cwd: absPath(cwd), brief: `queue/briefs/${id}.md`,
  agent: { kind },
})

const freshLog = async (name: string) => FileEventLog.open(absPath(scratch), runId(name))

/** One daemon tick in the order `main.ts` runs it: the missing-folder gate, then the trust gates, then `decide`. */
async function tick(log: FileEventLog, queue: readonly Task[], seeded: RunState = EMPTY_RUN_STATE(SEED)) {
  const replay = () => log.replay({ ...seeded, queue, phase: 'dispatching' })
  let state = await replay()
  let changed = await gateMissingFolder({ state, log, folder, now: NOW })
  if (changed) state = await replay()
  const configFile = join(scratch, 'codex', 'config.toml')
  if (await gateCodexTrust({ state, log, folder, configFile, now: NOW })) { changed = true; state = await replay() }
  if (await gateFolderTrust({ state, log, folder, trustedFolders: [], now: NOW })) { changed = true; state = await replay() }
  const starts = decide(state, NOW).commands.flatMap((command) => (command.kind === 'start-task' ? [String(command.task)] : []))
  return { changed, state, starts }
}

describe('gateMissingFolder', () => {
  const kinds = ['claude', 'codex', 'cursor', 'copilot', 'opencode', 'pi', 'agy'] as const

  for (const kind of kinds) {
    it(`holds a ${kind} row whose folder does not exist, and says the folder is missing`, async () => {
      const log = await freshLog(`missing-${kind}`)
      const { state } = await tick(log, [row('lost', absent, kind)])
      expect(state.heldRows).toHaveLength(1)
      const why = state.heldRows?.[0]?.why ?? ''
      expect(why.startsWith('missing-folder:')).toBe(true)
      expect(why).toContain(absent)
      expect(why).toContain('does not exist')
      expect(why).not.toContain('trust')
      await log.close()
    })
  }

  it('holds the row before it takes the one seat, so the row behind starts', async () => {
    const log = await freshLog('seat')
    const { starts } = await tick(log, [row('lost', absent, 'codex'), row('found', present, 'claude')])
    expect(starts).toEqual(['found'])
    await log.close()
  })

  it('holds once, not once a tick', async () => {
    const log = await freshLog('once')
    const rows = [row('lost', absent, 'codex')]
    expect((await tick(log, rows)).changed).toBe(true)
    const second = await tick(log, rows)
    expect(second.changed).toBe(false)
    expect(second.state.heldRows).toHaveLength(1)
    await log.close()
  })

  it('lifts the hold when the folder appears, and the row starts', async () => {
    const log = await freshLog('appears')
    const later = join(scratch, 'trees', 'appears-later')
    const rows = [row('later', later, 'claude')]
    expect((await tick(log, rows)).starts).toEqual([])
    mkdirSync(later, { recursive: true })
    const after = await tick(log, rows)
    expect(after.state.heldRows ?? []).toHaveLength(0)
    expect(after.starts).toEqual(['later'])
    await log.close()
  })

  it('takes a Codex row over from the trust hold that blamed the config file', async () => {
    const log = await freshLog('takeover')
    const rows = [row('lost', absent, 'codex')]
    // The gate as it ran before: only the trust gates, which hold the missing folder as untrusted.
    let state = await log.replay({ ...EMPTY_RUN_STATE(SEED), queue: rows, phase: 'dispatching' })
    await gateCodexTrust({ state, log, folder, configFile: join(scratch, 'codex', 'config.toml'), now: NOW })
    state = await log.replay({ ...EMPTY_RUN_STATE(SEED), queue: rows, phase: 'dispatching' })
    expect(state.heldRows?.[0]?.why.startsWith('trust-codex:')).toBe(true)

    const { state: after } = await tick(log, rows)
    expect(after.heldRows).toHaveLength(1)
    expect(after.heldRows?.[0]?.why.startsWith('missing-folder:')).toBe(true)
    await log.close()
  })

  it('leaves a row held for another reason alone', async () => {
    const log = await freshLog('other-hold')
    const origin = { kind: 'source', source: 'test' } as never
    await log.append({ at: NOW, origin, causedBy: null, kind: 'task.held', task: taskId('lost'), cwd: absent, file: '', why: 'disk-low: not enough space' })
    const { state } = await tick(log, [row('lost', absent, 'claude')])
    expect(state.heldRows?.map((held) => held.why)).toEqual(['disk-low: not enough space'])
    await log.close()
  })

  it('treats a folder it cannot read as present', async () => {
    const log = await freshLog('unreadable')
    const rows = [row('guarded', present, 'claude')]
    const state = await log.replay({ ...EMPTY_RUN_STATE(SEED), queue: rows, phase: 'dispatching' })
    const refused = async () => true
    expect(await gateMissingFolder({ state, log, folder, now: NOW, exists: refused })).toBe(false)
    await log.close()
  })
})
