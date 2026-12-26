import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { doctor } from '../src/doctor.js'
import { init } from '../src/install.js'
import { readConfig, writeConfig } from '../src/install-config.js'
import { installFixture } from './install-fixture.js'

/** Set to build an agy launch line that passes no `--mode`, which no release should. */
const launch = vi.hoisted(() => ({ withoutMode: false }))
vi.mock('@positronic/deciding', async original => {
  const real = await original<typeof import('@positronic/deciding')>()
  return { ...real, argsFor: (...args: Parameters<typeof real.argsFor>) => launch.withoutMode && args[0] === 'agy' ? [] : real.argsFor(...args) }
})

/** What doctor says of agy's two mode lines on an instance whose settings file holds `content`. */
async function modeLines(content: string): Promise<readonly string[]> {
  const fixture = await installFixture()
  try {
    const answers = ['nova', fixture.folder, 'codex', '', '']
    await init([], async () => answers.shift()!, fixture.home, fixture.run, fixture.pkg, '24.0.0', {})
    await writeConfig({ ...await readConfig(fixture.folder), taskAgents: { default: { kind: 'agy' }, byClass: {} } })
    const settings = join(fixture.home, '.gemini/antigravity-cli/settings.json')
    await mkdir(dirname(settings), { recursive: true })
    await writeFile(settings, content)
    const { stdout } = await doctor(fixture.folder, fixture.home, fixture.run, fixture.pkg, {})
    return stdout.split('\n').filter(line => /agy (launch|automatic) mode/.test(line)).map(line => line.replace(/; fix: .*/, ''))
  } finally { await fixture.close() }
}

test.each(['{"agentMode": ""}', '{"agentMode": "ask"}', '{}'])('doctor is green on the saved mode %s, as the launch line passes its own', async content => {
  expect(await modeLines(content)).toEqual(['green agy launch mode', 'green agy automatic mode'])
})

test('doctor stays red when neither the launch line nor the settings file gives a mode', async () => {
  launch.withoutMode = true
  try {
    expect(await modeLines('{"agentMode": ""}')).toEqual([
      'red agy launch mode: Error: Positronic must launch agy with --mode auto',
      'red agy automatic mode: Error: ~/.gemini/antigravity-cli/settings.json must set agentMode to auto',
    ])
  } finally { launch.withoutMode = false }
})
