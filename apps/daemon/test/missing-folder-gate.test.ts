import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { decide } from '../../../packages/deciding/src/decide.js'
import { EMPTY_RUN_STATE } from '../../../packages/deciding/src/event.js'
import type { RunSeed, RunState } from '../../../packages/deciding/src/event.js'
import { absPath, clockFace, costPerPoint, dollars, instant, mins, paneId, percent, runId, taskId, zone } from '../../../packages/deciding/src/primitives.js'
import type { Task } from '../../../packages/deciding/src/queue.js'
import { missingLine, recapFactsFor } from '../../../packages/deciding/src/recap.js'
import { FileEventLog } from '../../../packages/store/src/file-event-log.js'
import { gateCodexTrust } from '../src/codex-trust-reader.js'
import { gateFolderTrust } from '../src/folder-trust-gate.js'
import { folderExists, gateMissingFolder } from '../src/missing-folder-gate.js'
import { scratchDaemon } from './support/scratch-daemon.js'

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

  it('counts only a missing entry or a non-folder as missing', async () => {
    const loop = join(scratch, 'loop')
    symlinkSync('loop', loop)
    const file = join(scratch, 'a-file')
    writeFileSync(file, '')
    // A link to itself cannot be read (ELOOP): the folder is not known to be gone.
    expect(await folderExists(loop)).toBe(true)
    expect(await folderExists(present)).toBe(true)
    expect(await folderExists(absent)).toBe(false)
    expect(await folderExists(file)).toBe(false)
    expect(await folderExists(join(file, 'below'))).toBe(false)
  })
})

const claudeRow = (id: string, cwd: string) => ({ id, budget: 1, minutes: 5, lock: null, cwd, brief: `do ${id}`, agent: { kind: 'claude' } })

describe('a row waiting `after` one whose folder is missing', () => {
  it('ends on a recap when another row waits `after` the held one', async () => {
    const daemon = await scratchDaemon('missing-folder-after')
    try {
      await daemon.add(claudeRow('lost', join(daemon.scratch, 'no-such-tree')))
      await daemon.add({ ...claudeRow('next', daemon.folder), preconditions: [{ kind: 'after', tasks: ['lost'] }] })
      await daemon.session.readInputs()
      for (let tick = 0; tick < 4; tick += 1) await daemon.session.nextDecision()

      const state = await daemon.session.log.replay(EMPTY_RUN_STATE(SEED))
      expect(state.phase).toBe('reporting')
      const line = missingLine(recapFactsFor(state))
      expect(line).toContain('lost — missing-folder:')
      expect(line).toContain('- next')
    } finally {
      await daemon.close()
    }
  })
})

describe('a queued row whose folder is missing, at the daemon entry point', () => {

  it('holds a Claude row once, never starts it, and ends the run on a recap that lists it', async () => {
    const daemon = await scratchDaemon('missing-folder-run')
    try {
      await daemon.add(claudeRow('lost', join(daemon.scratch, 'no-such-tree')))
      await daemon.session.readInputs()
      const decision = await daemon.session.nextDecision()
      await daemon.session.nextDecision()

      expect(decision.commands.filter((command) => command.kind === 'start-task')).toEqual([])
      const events = await daemon.session.log.events()
      const holds = events.flatMap((event) => (event.kind === 'task.held' ? [event.why] : []))
      expect(holds).toHaveLength(1)
      expect(holds[0]).toMatch(/^missing-folder: .* does not exist/)
      expect(events.map((event) => event.kind)).not.toContain('run.ended')

      const state = await daemon.session.log.replay(EMPTY_RUN_STATE(SEED))
      expect(state.phase).toBe('reporting')
      const line = missingLine(recapFactsFor(state))
      expect(line).toContain('lost — missing-folder:')
      expect(line).not.toContain('does not trust')
    } finally {
      await daemon.close()
    }
  })

  it('ends on a recap too when the run was already dispatching', async () => {
    const daemon = await scratchDaemon('missing-folder-dispatching')
    try {
      await daemon.add(claudeRow('lost', join(daemon.scratch, 'no-such-tree')))
      // A startable second row takes the run into `dispatching`; dropping it leaves only the held one.
      await daemon.add(claudeRow('found', daemon.folder))
      await daemon.session.readInputs()
      await daemon.session.nextDecision()
      expect((await daemon.session.log.replay(EMPTY_RUN_STATE(SEED))).phase).toBe('dispatching')

      await daemon.drop('found')
      await daemon.session.readInputs()
      for (let tick = 0; tick < 4; tick += 1) await daemon.session.nextDecision()

      const state = await daemon.session.log.replay(EMPTY_RUN_STATE(SEED))
      expect(state.phase).toBe('reporting')
      expect(missingLine(recapFactsFor(state))).toContain('lost — missing-folder:')
    } finally {
      await daemon.close()
    }
  })

  it('refuses a proposed start of the row, as the weekly route makes one', async () => {
    const daemon = await scratchDaemon('missing-folder-proposed')
    try {
      await daemon.add(claudeRow('lost', join(daemon.scratch, 'no-such-tree')))
      // A second row keeps the run out of `reporting`, where the gates do not look.
      await daemon.add(claudeRow('found', daemon.folder))
      await daemon.session.readInputs()
      const now = instant(daemon.clock())
      await daemon.session.log.append({
        kind: 'window.read', at: now,
        readings: [{
          kind: 'reading', percent: percent(20), resetFace: clockFace('3:00am'), readAt: now,
          source: paneId('w1:p1'), paneState: 'working', instrument: 'payload', weekPercent: null,
        }],
      })
      const admitted = await daemon.session.admit({
        phase: 'dispatching', events: [],
        commands: [{ kind: 'start-task', task: taskId('lost') }, { kind: 'start-task', task: taskId('found') }] as never,
      })
      expect(admitted.commands.flatMap((command) => (command.kind === 'start-task' ? [String(command.task)] : []))).toEqual(['found'])
    } finally {
      await daemon.close()
    }
  })
})
