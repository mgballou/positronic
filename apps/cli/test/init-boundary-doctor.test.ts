import { readFile } from 'node:fs/promises'
import { expect, test } from 'vitest'
import { readmeRoutes } from './readme-routes.js'
import { closeScratchRelease, scratchInstall } from './scratch-install.js'
import { readConfig, writeConfig } from '../src/install-config.js'

test('every documented route runs doctor green through the installed CLI', async () => {
  const routes = readmeRoutes(await readFile('README.md', 'utf8'))
  expect(routes).toHaveLength(10)

  try {
    for (const route of routes) {
      expect(route.code, `${route.name} must invoke doctor`).toMatch(/positronic doctor --folder "\$INSTANCE_FOLDER"/)
      const scratch = await scratchInstall({ stubGit: true, stubNpx: true })
      try {
        if (route.needsInstall) scratch.execute(routes.find(candidate => candidate.name === 'install')!.code)
        if (route.laneConfigured) {
          const config = await readConfig(scratch.folder)
          config.lanes = [{ name: 'night', at: '23:00', until: '07:00', on: false }]
          await writeConfig(config)
        }

        const output = scratch.execute(route.code)
        const doctorLines = output.split('\n').filter(line => /^(green|red) /.test(line))
        expect(doctorLines, `${route.name} must print doctor checks`).not.toHaveLength(0)
        expect(doctorLines, `${route.name} doctor output`).toEqual(doctorLines.filter(line => line.startsWith('green ')))
        expect(doctorLines, `${route.name} doctor config`).toContain('green config')
        expect(doctorLines, `${route.name} doctor chat`).toContain('green chat')
      } finally {
        await scratch.close()
      }
    }
  } finally {
    await closeScratchRelease()
  }
}, 720_000)
