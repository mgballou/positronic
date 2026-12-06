import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, it } from 'vitest'

import { CLAUDE_CODE_FIXTURES } from '../../../packages/deciding/src/adapter-kit/fixtures/claude-code.js'
import { CODEX_FIXTURES } from '../../../packages/deciding/src/adapter-kit/fixtures/codex.js'
import { COPILOT_FIXTURES } from '../../../packages/deciding/src/adapter-kit/fixtures/copilot.js'
import { CURSOR_FIXTURES } from '../../../packages/deciding/src/adapter-kit/fixtures/cursor.js'
import { OPENCODE_FIXTURES } from '../../../packages/deciding/src/adapter-kit/fixtures/opencode.js'
import { HARNESS_ADAPTERS } from '../../../packages/deciding/src/adapters/registry.js'
import type { IntegrationAdapter } from '../../../packages/deciding/src/integration-adapter.js'
import { repository } from '../../../packages/runtime/src/index.js'
import type { HandoffPorts } from '../../../packages/runtime/src/handoff.js'
import { handoffCommand } from '../../cli/src/handoff-command.js'
import { handoffsDir } from '../../cli/src/handoff-command.js'
import { questions } from '../../cli/src/install-config.js'

const scenarios = [
  { name: 'claude-code', harness: 'claude', fixtures: CLAUDE_CODE_FIXTURES },
  { name: 'codex', harness: 'codex', fixtures: CODEX_FIXTURES },
  { name: 'cursor', harness: 'cursor', fixtures: CURSOR_FIXTURES },
  { name: 'copilot', harness: 'copilot', fixtures: COPILOT_FIXTURES },
  { name: 'opencode', harness: 'opencode', fixtures: OPENCODE_FIXTURES },
] as const

it('replays each recorded harness screen around a same-session handoff stop, resume and finish', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-handoff-harnesses-'))
  const previousStateHome = process.env['XDG_STATE_HOME']
  process.env['XDG_STATE_HOME'] = join(scratch, 'state')

  try {
    for (const scenario of scenarios) {
      const home = join(scratch, scenario.name, 'home')
      const folder = join(scratch, scenario.name, 'instance')
      const repo = join(scratch, scenario.name, 'repo')
      await Promise.all([mkdir(home, { recursive: true }), mkdir(folder, { recursive: true }), mkdir(repo, { recursive: true })])
      const answers = ['nova', folder, scenario.harness, scenario.harness, '']
      const config = await questions(async () => answers.shift() ?? '', home)
      const fixture = scenario.fixtures[0]
      if (fixture === undefined) throw new Error(`no recorded screen fixture for ${scenario.name}`)

      const launches: { harness: string; command: string; args: readonly string[] }[] = []
      const adapter = makeAdapter(scenario.harness, async (launch) => {
        launches.push({ harness: scenario.name, command: launch.command, args: launch.args })
        return { runner: `recorded:${scenario.name}` }
      })
      const readiness = adapter.readiness(fixture.input.text)
      expect(readiness).toEqual(fixture.expected)

      const session = `session:${scenario.name}`
      const calls: { operation: string; sessionId?: string; stop?: string; reply?: string }[] = []
      const ports: HandoffPorts = {
        harness: {
          start: async ({ repo: startedRepo, ask, stops }) => {
            expect(startedRepo).toBe(repo)
            expect(ask).toBe('Implement the requested change')
            expect(stops).toEqual(['review'])
            const started = await adapter.start({ name: scenario.name, model: '', cwd: repo, args: [] })
            expect(started.runner).toBe(`recorded:${scenario.name}`)
            return session
          },
          stop: async (sessionId, stop) => { calls.push({ operation: 'stop', sessionId, stop }) },
          resume: async (sessionId, reply) => { calls.push({ operation: 'resume', sessionId, reply }) },
        },
        reportBack: {
          resolver: { resolve: (role, instance) => role === 'chat' && instance === 'nova' ? 'chat-session' : null },
          deliver: async () => undefined,
        },
      }
      const run = (args: string[]) => handoffCommand([...args, '--folder', folder], config, () => ports)

      const started = await run(['handoff', repo, '--ask', 'Implement the requested change', '--stop-after', 'review'])
      expect(started.code).toBe(0)
      const id = started.stdout.split(/\s/)[0]
      if (id === undefined || id.length === 0) throw new Error('handoff command did not return its id')
      expect((await run(['handoff', 'stop', id, '--at', 'review'])).code).toBe(0)
      expect((await run(['handoff', 'resume', id, '--reply', 'Apply the review notes'])).code).toBe(0)
      expect((await run(['handoff', 'finish', id, '--outcome', 'Finished the requested change'])).code).toBe(0)

      const record = await repository('workRecord').read(join(handoffsDir(config), `${id}.json`))
      expect(record).toMatchObject({ id, harness: scenario.harness, state: 'done', handoff: { sessionId: session } })
      expect(calls).toEqual([
        { operation: 'stop', sessionId: session, stop: 'review' },
        { operation: 'resume', sessionId: session, reply: 'Apply the review notes' },
      ])
      expect(launches).toHaveLength(1)
      expect(launches[0]?.harness).toBe(scenario.name)
    }
  } finally {
    if (previousStateHome === undefined) delete process.env['XDG_STATE_HOME']
    else process.env['XDG_STATE_HOME'] = previousStateHome
    await rm(scratch, { recursive: true, force: true })
  }
}, 30_000)

function makeAdapter(
  harness: typeof scenarios[number]['harness'],
  launch: Parameters<typeof HARNESS_ADAPTERS['claude-code']>[0]['launch'],
): IntegrationAdapter {
  const configRoot = '/recorded/config'
  switch (harness) {
    case 'claude': return HARNESS_ADAPTERS['claude-code']({ configRoot, launch })
    case 'codex': return HARNESS_ADAPTERS.codex({ configRoot, launch })
    case 'cursor': return HARNESS_ADAPTERS.cursor({ configRoot, launch })
    case 'copilot': return HARNESS_ADAPTERS.copilot({ configRoot, launch })
    case 'opencode': return HARNESS_ADAPTERS.opencode({ configRoot, launch })
  }
}
