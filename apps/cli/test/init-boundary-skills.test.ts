import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { afterAll, expect, test } from 'vitest'
import { closeScratchRelease, scratchInstall } from './scratch-install.js'
import { readmeRoutes } from './readme-routes.js'
import { HARNESSES } from '../src/install-config.js'

afterAll(closeScratchRelease)

test('init installs a discoverable skill for every harness and skips a listed folder', async () => {
  const scratch = await scratchInstall()
  try {
    const skippedFolder = join(scratch.home, '.cursor/skills')
    await mkdir(join(scratch.home, '.local/state/positronic/machine'), { recursive: true })
    await writeFile(join(scratch.home, '.local/state/positronic/machine/machine.json'), JSON.stringify({ skipSkillFolders: [skippedFolder] }))

    const installRoute = readmeRoutes(await readFile('README.md', 'utf8')).find(route => route.name === 'install')!
    const output = scratch.execute(
      installRoute.code,
      `nova\n${scratch.folder}\ncodex\n${HARNESSES.join(',')}\n\n`,
    )
    expect(output).toContain(`Installed nova in ${scratch.folder}`)

    for (const harness of HARNESSES) {
      if (harness === 'cursor') continue
      const executable = harness
      const discovery = execFileSync(executable, [], {
        cwd: scratch.root,
        env: { ...scratch.env, POSITRONIC_TEST_DISCOVER_SKILL: 'asking-nova' },
        encoding: 'utf8',
        timeout: 10_000,
      })
      expect(discovery).toContain(`discovered asking-nova for ${harness}`)
    }

    await expect(readFile(join(skippedFolder, 'asking-nova/SKILL.md'))).rejects.toMatchObject({ code: 'ENOENT' })
    const sharedSkill = await readFile(join(scratch.home, '.agents/skills/asking-nova/SKILL.md'), 'utf8')
    expect(sharedSkill).toContain('name: asking-nova')
    const calls = (await readFile(scratch.env['POSITRONIC_TEST_LOG']!, 'utf8'))
      .trim().split('\n').map(line => JSON.parse(line) as { tool?: string; home?: string })
    expect(calls.some(call => call.tool === 'codex' && call.home === scratch.home)).toBe(true)
  } finally {
    await scratch.close()
  }
}, 300_000)
