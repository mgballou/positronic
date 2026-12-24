import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

import { EMPTY_RUN_STATE, costPerPoint, mins, percent, runId, zone } from '../../../packages/deciding/src/index.js'
import type { EventLog } from '../../../packages/store/src/event-log.js'
import { questions, writeConfig } from '../../cli/src/install-config.js'
import { remindCommand } from '../../cli/src/remind-command.js'
import { wake } from '../../cli/src/schedule-command.js'
import { runPromptWake } from '../src/run-prompts.js'
import { scratchDaemon } from './support/scratch-daemon.js'

const stubs = vi.hoisted(() => ({ home: '' }))
vi.mock('node:os', async (original) => ({ ...await original<typeof import('node:os')>(), homedir: () => stubs.home || '/nonexistent' }))

const bulkDue = Array.from({ length: 1500 }, (_, i) => '- [ ] ' + (i + 1) + ' 2026-11-03: ' + '界'.repeat(80) + '\n').join('')
const bulkBad = 'not a reminder\n'.repeat(3000)

const ready = JSON.stringify({ result: { agent: { interactive_ready: true, agent_status: 'idle' } } })

/** An instance with a night and a noon lane, and `positronic wake` for either at a time the test names. */
async function instance() {
  const folder = await mkdtemp(join(tmpdir(), 'positronic-reminders-wake-'))
  stubs.home = folder
  const env = { HOME: folder, XDG_STATE_HOME: join(folder, 'state') }
  const answers = ['nova', folder, 'claude', '', 'night@23:00-07:00,noon@12:00-16:00']
  await writeConfig(await questions(async () => answers.shift()!, folder))
  return {
    folder,
    remind: async (now: Date, ...args: string[]) => {
      const result = await remindCommand([...args, '--folder', folder], env, () => now.getTime())
      expect(result.stderr).toBe('')
    },
    wakeAt: async (lane: string, now: Date) => {
      const sent: string[] = []
      const run = (program: string, args: string[]) => {
        if (program === 'herdr' && args[3] === 'prompt') {
          const text = args.at(-1)!
          if (Buffer.byteLength(text) >= 128 * 1024) throw new Error('E2BIG')
          sent.push(text)
        }
        return ready
      }
      expect(await wake(folder, lane, run, now, async () => 2n ** 31n)).toBe(`Lane ${lane} delivered.\n`)
      return sent[0]!
    },
    close: () => rm(folder, { recursive: true, force: true }),
  }
}

describe('positronic wake', () => {
  it('raises in November, in each lane, what a person said in June, until it is done', async () => {
    const box = await instance()
    try {
      await box.remind(new Date(2026, 5, 10, 9), 'add', '2026-11-03', 'Renew', 'the', 'certificate')
      expect(await box.wakeAt('night', new Date(2026, 10, 2, 23, 30))).not.toContain('Renew')
      expect(await box.wakeAt('noon', new Date(2026, 10, 3, 12, 0))).toContain('- 1, due today (2026-11-03): Renew the certificate')
      expect(await box.wakeAt('night', new Date(2026, 10, 5, 23, 30))).toContain('- 1, due 2026-11-03, 2 days late: Renew the certificate')
      await box.remind(new Date(2026, 10, 6, 9), 'done', '1')
      expect(await box.wakeAt('noon', new Date(2026, 10, 6, 12, 0))).not.toContain('Renew')
    } finally { await box.close() }
  })

  it('still wakes the lane when the file is bad, and names the line', async () => {
    const box = await instance()
    try {
      await writeFile(join(box.folder, 'reminders.md'), '# Reminders\nnext week: Renew\n')
      const text = await box.wakeAt('night', new Date(2026, 10, 3, 23, 30))
      expect(text).toContain('Run lane night within its declared scope.')
      expect(text).toContain('line 2: not a reminder')
    } finally { await box.close() }
  })
  it.each([['due reminders', bulkDue, 'remind list'], ['invalid lines', bulkBad, 'line 1: not a reminder']])('delivers a bounded prompt with many %s', async (_kind, body, expected) => {
    const box = await instance()
    try {
      await writeFile(join(box.folder, 'reminders.md'), body)
      const text = await box.wakeAt('night', new Date(2026, 10, 3, 23, 30))
      expect(Buffer.byteLength(text)).toBeLessThan(32 * 1024)
      expect(text).toContain(expected)
      expect(text).toContain('omitted')
    } finally { await box.close() }
  })

})

describe("the daemon's lane wake", () => {
  it('raises a due reminder in the first prompt of a booted run', async () => {
    const daemon = await scratchDaemon('reminder-wake')
    try {
      await writeFile(join(daemon.folder, 'reminders.md'), '- [ ] 4 2026-01-12: Renew the certificate\n- [ ] 5 2026-01-15: Not yet\n')
      await daemon.session.readInputs()
      expect(daemon.sent[0]).toContain('- 4, due 2026-01-12, 2 days late: Renew the certificate')
      expect(daemon.sent[0]).not.toContain('Not yet')
    } finally { await daemon.close() }
  })

  it.each(['midnight-wake', 'noon-wake', 'lane-wake'] as const)("%s reads the file at the send, in the run's zone, and keeps the words as written", async (kind) => {
    const folder = await mkdtemp(join(tmpdir(), 'positronic-reminders-kind-'))
    try {
      const seed = {
        zone: zone('Asia/Tokyo'), rate: costPerPoint(0.39), ceiling: percent(85), deadline: null,
        concurrency: 1, idleSpan: mins(20), refill: true, recapWait: mins(10),
      }
      const state = { ...EMPTY_RUN_STATE(seed), runId: runId('unit-run') }
      const log = { replay: async () => state, append: async () => undefined } as unknown as EventLog
      const sent: string[] = []
      const put = runPromptWake({
        log, seed: state, clock: () => Date.parse('2026-11-02T18:00:00Z'), name: 'nova',
        context: { folder, lane: 'night', controlDir: '/state/control', recapPath: '/state/recap.json' },
        send: async (_kind, text) => { sent.push(text); return 'nova-runner' },
      })
      await put(kind)
      await writeFile(join(folder, 'reminders.md'), '- [ ] 1 2026-11-03: Renew {lane} and {governs}\n')
      await put(kind)
      expect(sent[0]).not.toContain('Reminders that are due')
      expect(sent[1]).toContain('- 1, due today (2026-11-03): Renew {lane} and {governs}')
      for (const [body, expected] of [[bulkDue, 'remind list'], [bulkBad, 'line 1: not a reminder']] as const) {
        await writeFile(join(folder, 'reminders.md'), body)
        await put(kind)
        const text = sent.at(-1)!
        expect(Buffer.byteLength(text)).toBeLessThan(32 * 1024)
        expect(text).toContain(expected)
        expect(text).toContain('omitted')
      }
    } finally { await rm(folder, { recursive: true, force: true }) }
  })
})
