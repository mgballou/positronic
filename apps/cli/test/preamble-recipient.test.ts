import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { questions, writeConfig } from '../src/install-config.js'
import { wake } from '../src/schedule-command.js'
import { preamble } from '../src/preamble.js'

const stubs = vi.hoisted(() => ({ home: '' }))

vi.mock('node:os', async importOriginal => ({ ...await importOriginal<typeof import('node:os')>(), homedir: () => stubs.home }))

const readyReply = JSON.stringify({ result: { agent: { interactive_ready: true, agent_status: 'idle' } } })

test('the lane wake prompt to the run pane carries no task-agent rules', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'positronic-preamble-recipient-'))
  stubs.home = folder
  try {
    const answers = ['test', folder, 'codex', '', 'night@23:00-07:00']
    const config = await questions(async () => answers.shift()!, folder)
    await mkdir(folder, { recursive: true })
    await writeConfig(config)
    const prompts: string[] = []
    const run = (program: string, args: string[]) => {
      if (program === 'herdr' && args[3] === 'prompt') prompts.push(args.at(-1)!)
      return readyReply
    }
    expect(await wake(folder, 'night', run, new Date(2026, 9, 11, 1, 0), async () => 2n ** 31n)).toBe('Lane night delivered.\n')
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toContain('## Goal')
    expect(prompts[0]).toContain('Run lane night within its declared scope.')
    expect(prompts[0]).not.toContain('## Self-check')
    expect(prompts[0]).not.toContain('findings.json')
    expect(preamble(config)).toContain('## Self-check')
    expect(preamble(config)).toContain('findings.json')
  } finally { await rm(folder, { recursive: true, force: true }) }
})
