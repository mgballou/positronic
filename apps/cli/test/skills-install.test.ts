import { cp, mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, test } from 'vitest'
import { HARNESSES, questions, writeConfig } from '../src/install-config.js'
import { writeSkills } from '../src/skills.js'
import { upgrade } from '../src/upgrade.js'

test('every harness home gets the asking skill; machine skip is respected on install and upgrade', async () => {
  const home = await mkdtemp(join(tmpdir(), 'positronic-skills-'))
  try {
    await mkdir(join(home, '.claude-work'))
    await mkdir(join(home, '.config/positronic/other/claude'), { recursive: true })
    await mkdir(join(home, '.config/positronic'), { recursive: true })
    const answers = ['nova', join(home, 'instance'), 'codex', '', '']
    const config = await questions(async () => answers.shift()!, home)
    const accountRoot = join(home, 'codex-account')
    config.integrations = [{ name: 'account', harness: 'codex', modelFamilies: [], configRoots: { codex: accountRoot } }]
    const skip = join(config.roots.cursor, 'skills')
    await mkdir(join(home, '.local/state/positronic/machine'), { recursive: true })
    await writeFile(join(home, '.local/state/positronic/machine/machine.json'), JSON.stringify({ skipSkillFolders: [skip] }))
    const pkg = join(home, 'package')
    await mkdir(join(pkg, 'bin'), { recursive: true })
    await mkdir(join(pkg, 'engine'))
    await writeFile(join(pkg, 'bin/positronic.mjs'), '#!/usr/bin/env node\n')
    await writeFile(join(pkg, 'package.json'), '{"version":"0.1.0"}')
    await cp(resolve('skills'), join(pkg, 'skills'), { recursive: true })
    await cp(resolve('skeleton'), join(pkg, 'skeleton'), { recursive: true })
    const folders = await writeSkills(config, home, {}, pkg)
    expect(folders).toContain(join(home, '.agents/skills'))
    expect(folders).not.toContain(join(home, '.claude-work/skills'))
    expect(folders).not.toContain(join(home, '.config/positronic/other/claude/skills'))
    expect(folders).toContain(join(accountRoot, 'skills'))
    for (const harness of HARNESSES) {
      const file = join(config.roots[harness], 'skills/asking-nova/SKILL.md')
      if (harness === 'cursor') await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' })
      else expect(await readFile(file, 'utf8')).toContain('herdr --session nova agent prompt nova')
    }
    const unrelatedSkill = join(home, '.agents/skills/asking-other')
    await mkdir(unrelatedSkill, { recursive: true })
    await writeFile(join(unrelatedSkill, 'SKILL.md'), `Read ${config.folder}-other/CAPABILITIES.md for a different instance.`)
    config.name = 'renamed'
    await writeSkills(config, home, {}, pkg)
    for (const folder of folders) {
      await expect(readFile(join(folder, 'asking-nova/SKILL.md'))).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await readFile(join(folder, 'asking-renamed/SKILL.md'), 'utf8')).toContain('herdr --session nova agent prompt renamed')
    }
    expect(await readFile(join(unrelatedSkill, 'SKILL.md'), 'utf8')).toContain(`${config.folder}-other`)
    await mkdir(config.folder)
    await writeConfig(config)
    await writeFile(join(config.folder, 'README.md'), 'my edits')
    expect((await upgrade(config.folder, home, {}, false, pkg, () => '{}')).stdout).toContain('my edits')
    await upgrade(config.folder, home, {}, true, pkg, () => '{}')
    expect(await readFile(join(config.folder, 'README.md'), 'utf8')).toBe('my edits')
    await expect(readFile(join(skip, 'asking-nova/SKILL.md'))).rejects.toMatchObject({ code: 'ENOENT' })
  } finally { await rm(home, { recursive: true, force: true }) }
}, 30000)

test("upgrade leaves the instance's own asking skill as it is, and writes Positronic's beside it elsewhere", async () => {
  // Road map, 4 December, S2: `upgrade --apply` cut the desk's 12,662-byte skill to Positronic's 722.
  const home = await mkdtemp(join(tmpdir(), 'positronic-own-skill-'))
  try {
    const answers = ['nova', join(home, 'instance'), 'codex', '', '']
    const config = await questions(async () => answers.shift()!, home)
    const pkg = join(home, 'package')
    await mkdir(join(pkg, 'bin'), { recursive: true })
    await mkdir(join(pkg, 'engine'))
    await writeFile(join(pkg, 'bin/positronic.mjs'), '#!/usr/bin/env node\n')
    await writeFile(join(pkg, 'package.json'), '{"version":"0.1.0"}')
    await cp(resolve('skills'), join(pkg, 'skills'), { recursive: true })
    await cp(resolve('skeleton'), join(pkg, 'skeleton'), { recursive: true })
    const own = join(home, '.agents/skills/asking-nova/SKILL.md')
    const text = `---\nname: asking-nova\ndescription: The desk's own route.\n---\n\nRun ask.py report.\n${'detail\n'.repeat(2000)}`
    await mkdir(join(home, '.agents/skills/asking-nova'), { recursive: true })
    await writeFile(own, text)
    await mkdir(config.folder)
    await writeConfig(config)
    await upgrade(config.folder, home, {}, true, pkg, () => '{}')
    expect(await readFile(own, 'utf8')).toBe(text)
    expect(await readFile(join(config.roots.claude, 'skills/asking-nova/SKILL.md'), 'utf8')).toContain('herdr --session nova agent prompt nova')
  } finally { await rm(home, { recursive: true, force: true }) }
}, 30000)
