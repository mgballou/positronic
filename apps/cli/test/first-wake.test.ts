import { cp, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, test } from 'vitest'
import { questions, writeConfig } from '../src/install-config.js'
import { finishFirstWake, requestFirstWake } from '../src/first-wake.js'
import { preamble } from '../src/preamble.js'

test('scripted first wake changes defaults and runs the suite last, recording completion only on green', async () => {
  const home = await mkdtemp(join(tmpdir(), 'positronic-wake-'))
  try {
    const folder = join(home, 'instance')
    await cp(resolve('skeleton'), folder, { recursive: true })
    const answers = ['nova', folder, 'pi', '', '']
    const config = await questions(async () => answers.shift()!, home)
    config.seeds = { rate: 9, ceiling: 30 }
    config.chat.harness = 'opencode'
    await writeConfig(config)
    let brief = ''
    requestFirstWake(config, (_program, args) => { brief = args.at(-1)!; return '' })
    expect(brief).toContain('Ask only what the person knows')
    expect(brief).toContain('last step')
    expect(brief).toContain('## Goal')
    expect(brief).not.toContain('## Self-check')
    expect(brief).not.toContain('findings.json')
    const run = (program: string, args: string[], cwd?: string) => execFileSync(program, args, { cwd: cwd!, encoding: 'utf8', timeout: 10000 })
    const stateHome = join(home, '.local/state')
    expect(await finishFirstWake(config, home, run, { XDG_STATE_HOME: stateHome })).toContain('# fail 0')
    const marker = join(home, '.local/state/positronic/nova/first-wake.json')
    expect(JSON.parse(await readFile(marker, 'utf8')).complete).toBe(true)
    await rm(marker)
    await writeFile(join(folder, 'test/personal.test.mjs'), "import { test } from 'node:test'; test('personal check', () => { throw new Error('failure') })")
    await expect(finishFirstWake(config, home, run, { XDG_STATE_HOME: stateHome })).rejects.toThrow()
    await expect(readFile(marker)).rejects.toMatchObject({ code: 'ENOENT' })
    await rm(join(folder, 'test/personal.test.mjs'))
    await writeFile(join(folder, 'positronic.config.json'), '{}')
    await expect(finishFirstWake(config, home, run, { XDG_STATE_HOME: stateHome })).rejects.toThrow()
    await expect(readFile(marker)).rejects.toMatchObject({ code: 'ENOENT' })
  } finally { await rm(home, { recursive: true, force: true }) }
})

test('only the task-agent recipient carries the self-check and findings rules', () => {
  const config = { folder: '/work/project' } as never
  for (const recipient of ['chat-pane', 'run-pane'] as const) {
    const prompt = preamble(config, undefined, recipient)
    expect(prompt).toContain('## Goal')
    expect(prompt).toContain('CAPABILITIES.md')
    expect(prompt).not.toContain('## Self-check')
    expect(prompt).not.toContain('findings.json')
    expect(prompt).not.toContain('self-check.json')
  }
  for (const prompt of [preamble(config), preamble(config, undefined, 'task-agent')]) {
    expect(prompt).toContain('## Self-check')
    expect(prompt).toContain('findings.json')
  }
})
