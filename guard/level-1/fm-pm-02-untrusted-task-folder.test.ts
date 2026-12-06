/**
 * **FM-PM-02: a task starts in a folder its harness does not trust.**
 *
 * 16 September: a Codex pane stopped at a trust dialog that ate the task
 * prompt, and a five-hour window went unused. The catalog's test: queue a row
 * in an untrusted folder for each harness, and expect a hold at claim, not a
 * dialog; the test plan adds that no task prompt is sent into a trust dialog.
 *
 * Codex rows are held at claim (`gateCodexTrust`). Claude Code and agy have
 * trust written before their start. Whatever slips past, the daemon reads the
 * pane before the brief goes in, and on every tick after: a trust prompt stops
 * the row with its folder named, and the brief is never typed into it.
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { questions } from '../../apps/cli/src/install-config.js'
import { folderTrust } from '../../apps/cli/src/trust.js'
import { gateCodexTrust } from '../../apps/daemon/src/codex-trust-reader.js'
import { RECORDED_SCREENS, SCREEN_GAPS } from '../../packages/deciding/src/adapter-kit/screens/index.js'
import { HARNESS_ADAPTER_NAMES } from '../../packages/deciding/src/adapters/harness.js'
import { decide } from '../../packages/deciding/src/decide.js'
import { EMPTY_RUN_STATE, reduce } from '../../packages/deciding/src/event.js'
import type { Event, EventDraft, RunSeed, RunState } from '../../packages/deciding/src/event.js'
import { absPath, costPerPoint, dollars, eventId, instant, mins, percent, runId, taskId, zone } from '../../packages/deciding/src/primitives.js'
import type { EventLog } from '../../packages/store/src/event-log.js'
import { START, unattendedPane, type UnattendedPane } from '../support/unattended-pane.js'

const screen = (needle: string): string => {
  const found = RECORDED_SCREENS.find((fixture) => fixture.text.includes(needle))
  if (found === undefined) throw new Error(`no recorded screen holds ${JSON.stringify(needle)}`)
  return found.text
}

const CLAUDE_TRUST = screen('Do you trust the files in this folder?')
const CODEX_HOOK_TRUST = screen('Do you trust them?')
const CODEX_READY = screen('• Done reading the brief')
const CLAUDE_READY = screen('Done. What changed:')

let root = ''
let row: UnattendedPane | undefined
afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true })
  root = ''
  await row?.close()
  row = undefined
})

/** The harnesses that keep an untrusted folder from reaching a task prompt, and how. */
const CLAIM_GATES = new Set(['codex'])
const TRUST_WRITTEN_BEFORE_START = new Set(['claude-code', 'agy'])

describe('FM-PM-02: a task folder is trusted before its harness starts there', () => {
  it('writes a scoped Codex trust entry for the instance folder', async () => {
    root = await mkdtemp(join(tmpdir(), 'positronic-fm-pm-02-'))
    const answers = ['nova', join(root, 'instance'), 'codex', '', '']
    const config = await questions(async () => answers.shift()!, root)

    await folderTrust(config, root)

    const text = await readFile(join(root, '.codex', 'config.toml'), 'utf8')
    expect(text).toContain(`[projects.${JSON.stringify(config.folder)}]`)
    expect(text).toContain('trust_level = "trusted"')
  })

  it('holds a Codex row in an untrusted folder at claim, with the folder named, and starts nothing', async () => {
    root = await mkdtemp(join(tmpdir(), 'positronic-fm-pm-02-'))
    const cwd = join(root, 'untrusted')
    await mkdir(cwd)
    const configFile = join(root, 'codex', 'config.toml')
    const seed: RunSeed = {
      zone: zone('America/New_York'), rate: costPerPoint(0.39), ceiling: percent(85), deadline: null,
      concurrency: 1, idleSpan: mins(20), refill: false, recapWait: mins(10),
    }
    const task = { id: taskId('codex-row'), budget: dollars(5), minutes: mins(30), lock: null, cwd: absPath(cwd), brief: 'b', agent: { kind: 'codex' as const } }
    let state: RunState = { ...EMPTY_RUN_STATE(seed), runId: runId('night-run'), phase: 'dispatching', queue: [task] }
    const appended: EventDraft[] = []
    const log = {
      append: async (draft: EventDraft) => {
        appended.push(draft)
        const event = { ...draft, id: eventId(`event-${String(appended.length)}`) } as Event
        state = reduce(state, event)
        return event
      },
    } as unknown as EventLog

    await gateCodexTrust({ state, log, folder: root, configFile, now: instant(START), readProjects: async () => null })

    expect(state.heldRows).toEqual([expect.objectContaining({ task: task.id, cwd, file: configFile, why: expect.stringContaining(cwd) })])
    expect(decide(state, instant(START)).commands.filter((command) => command.kind === 'start-task')).toEqual([])
  })

  it('writes Claude Code trust for the row\'s own folder as the daemon starts it', async () => {
    row = await unattendedPane('claude', CLAUDE_READY)
    await writeFile(join(row.home, '.claude.json'), '{"projects":{}}\n')
    await row.start()
    const written = JSON.parse(await readFile(join(row.home, '.claude.json'), 'utf8')) as {
      projects: Record<string, { hasTrustDialogAccepted?: boolean }>
    }
    expect(written.projects[row.folder]?.hasTrustDialogAccepted).toBe(true)
    expect(row.prompts()).toHaveLength(1)
  })
})

describe('FM-PM-02: no brief goes into a trust prompt', () => {
  it('sends no brief into a Claude Code trust prompt, and stops the row with its folder named', async () => {
    row = await unattendedPane('claude', CLAUDE_TRUST)
    await row.start()

    expect(row.prompts()).toEqual([])
    expect(row.log).toContainEqual(expect.objectContaining({
      kind: 'pane.screen_acted', action: 'stop', class: 'trust', rule: 'claude-code/trust-folder',
      why: expect.stringContaining(row.folder), screen: CLAUDE_TRUST,
    }))
    expect(row.log).toContainEqual(expect.objectContaining({ kind: 'task.abandoned', task: row.task.id, why: 'prompt-never-landed' }))
    expect(row.state().running).toEqual([])
    expect(row.paneOpen()).toBe(false)
    expect(row.keys()).toEqual([])
    expect(row.pages()).toEqual([])
  })

  it('stops a running Codex pane at a hook-trust prompt on the tick that finds it, and answers nothing', async () => {
    row = await unattendedPane('codex', CODEX_READY)
    await row.start()
    expect(row.prompts()).toHaveLength(1)
    row.show(CODEX_HOOK_TRUST)
    await row.tick()

    expect(row.log).toContainEqual(expect.objectContaining({ kind: 'pane.screen_acted', action: 'stop', class: 'trust', screen: CODEX_HOOK_TRUST }))
    expect(row.state().running).toEqual([])
    expect(row.keys()).toEqual([])
    expect(row.pages()).toEqual([])
  })

  it('(control) sends the brief when the pane is ready', async () => {
    row = await unattendedPane('codex', CODEX_READY)
    await row.start()
    expect(row.prompts()).toHaveLength(1)
    expect(row.kinds()).not.toContain('pane.screen_acted')
  })

})

describe('FM-PM-02: every harness', () => {
  it('names, for every harness, what keeps an untrusted folder from its task prompt, or the gap', () => {
    const recordedTrust = new Set(RECORDED_SCREENS.filter((fixture) => fixture.class === 'trust').map((fixture) => fixture.harness))
    const trustGaps = new Set(SCREEN_GAPS.filter((gap) => gap.class === 'trust').map((gap) => gap.harness))
    for (const harness of HARNESS_ADAPTER_NAMES) {
      const covered = CLAIM_GATES.has(harness) || TRUST_WRITTEN_BEFORE_START.has(harness) || recordedTrust.has(harness)
      expect(covered || trustGaps.has(harness), harness).toBe(true)
    }
    expect([...recordedTrust].sort()).toEqual(['claude-code', 'codex'])
  })

  it.todo('holds an untrusted folder at claim for cursor, copilot, opencode and pi: none of their trust stores or trust screens is recorded')
})
