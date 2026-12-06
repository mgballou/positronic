import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, it } from 'vitest'

import { UNANSWERED_ESCALATION_TIMEOUT } from '../packages/deciding/src/decide.js'
import { instant, ruleId, runId } from '../packages/deciding/src/primitives.js'
import { machineLocks } from '../packages/locks/src/index.js'
import { questions, writeConfig } from '../apps/cli/src/install-config.js'
import { boot } from '../apps/daemon/src/main.js'

it('ends an unanswered escalation after the configured timeout through the daemon wake/control path', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-escalation-timeout-'))
  const home = join(scratch, 'home')
  const folder = join(scratch, 'instance')
  const state = join(scratch, 'state')
  await mkdir(home)
  await mkdir(folder)
  const answers = ['nova', folder, 'codex', '', '']
  const config = await questions(async () => answers.shift()!, home)
  config.lanes.push({ name: 'night', at: '23:00', until: '08:00', on: true })
  await writeConfig(config)

  let now = Date.UTC(2026, 10, 13, 12)
  const run = runId('unanswered-escalation')
  const session = await boot(
    ['--config', folder, '--lane', 'night', '--run', run],
    { HOME: home, XDG_STATE_HOME: state },
    {
      now: () => now,
      locks: machineLocks({ instance: config.name, root: join(state, 'positronic', 'machine', 'locks') }),
      pullRequests: async () => [],
      probeHarness: async () => {},
    },
  )
  try {
    await session.log.append({
      at: instant(now), kind: 'fault.raised',
      origin: { kind: 'core', rule: ruleId('test-unanswered-escalation') }, causedBy: null,
      fault: { kind: 'unknown', detail: 'test escalation', snapshot: null },
    })
    await session.log.append({
      at: instant(now), kind: 'fault.escalated', prompt: 'recover-unknown-state',
      origin: { kind: 'core', rule: ruleId('test-unanswered-escalation') }, causedBy: null,
    })
    await session.log.append({
      at: instant(now), kind: 'phase.entered', from: 'idle', phase: 'escalating',
      origin: { kind: 'core', rule: ruleId('test-unanswered-escalation') }, causedBy: null,
    })

    await session.readInputs()
    const first = await session.nextDecision()
    expect(first.phase).toBe('escalating')
    await session.dispatch(first)

    now += UNANSWERED_ESCALATION_TIMEOUT - 1
    await session.readInputs()
    const before = await session.nextDecision()
    expect(before.phase).toBe('escalating')
    expect(before.events.some((event) => event.kind === 'run.ended')).toBe(false)

    now += 1
    await session.readInputs()
    const expired = await session.nextDecision()
    expect(expired.phase).toBe('stuck')
    await session.dispatch(expired)

    const events = await session.log.events()
    expect(events.find((event) => event.kind === 'fault.escalated')).toMatchObject({ prompt: 'recover-unknown-state' })
    expect(events.find((event) => event.kind === 'run.ended')).toMatchObject({
      outcome: 'unanswered-escalation:recover-unknown-state',
    })
  } finally {
    await session.close()
    await rm(scratch, { recursive: true, force: true })
  }
}, 30_000)
