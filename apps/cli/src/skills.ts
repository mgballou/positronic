import { mkdir, readdir, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { readMetadata, replaceFile } from '@positronic/runtime'
import { HARNESSES, harnessRoot } from './install-config.js'
import type { InstallConfig } from './install-config.js'
import type { Env } from './control.js'
import { machineConfig } from './machine.js'
import { releaseRoot } from './install-release.js'
import { namesFor } from '../../../packages/deciding/src/names.js'

export async function skillFolders(config: InstallConfig, home: string, env: Env = {}): Promise<string[]> {
  const machine = await machineConfig(home, env)
  const configuredRoots = [...HARNESSES.map(harness => harnessRoot(config, harness, home)),
    ...(config.integrations ?? []).flatMap(integration => HARNESSES.flatMap(harness =>
      integration.configRoots?.[harness] === undefined ? [] : [harnessRoot(config, harness, home, integration.name)]))]
  const folders = [join(home, '.agents/skills'),
    ...configuredRoots.map(root => join(root, 'skills'))]
  return [...new Set(folders.map(folder => resolve(folder)))].filter(folder => !machine.skipSkillFolders.map(value => resolve(value)).includes(folder))
}

/** A line only Positronic's own asking skill carries, whatever folder it names. */
const POSITRONIC_SKILL_LINE = "CAPABILITIES.md for the instance's current abilities and scope."

/**
 * Whether an asking skill on disk is one the instance wrote for itself rather than Positronic's.
 * An adopted instance's old engine had its own `asking-<name>` skill, which every handoff reports
 * through; Positronic leaves it as it is (road map, 4 December, S2).
 */
export const instanceOwnSkill = (text: string | null, skillName: string): boolean =>
  text !== null && text.includes(`name: ${skillName}`) && !text.includes(POSITRONIC_SKILL_LINE)

export async function writeSkills(config: InstallConfig, home: string, env: Env = {}, packaged = releaseRoot()): Promise<string[]> {
  const source = await readMetadata([packaged], join(packaged, 'skills/asking-instance/SKILL.md'))
  if (source === null) throw new Error('Release asking skill missing; fix: reinstall the release package')
  const body = source.replaceAll('@NAME@', config.name).replaceAll('@SESSION@', config.session).replaceAll('@FOLDER@', config.folder)
  const folders = await skillFolders(config, home, env)
  for (const folder of folders) {
    await mkdir(folder, { recursive: true })
    const destination = join(folder, namesFor(config.name).askingSkillName)
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith('asking-') || entry.name === namesFor(config.name).askingSkillName) continue
      const oldSkill = join(folder, entry.name, 'SKILL.md')
      if ((await readMetadata([folder], oldSkill))?.includes(`Read ${config.folder}/CAPABILITIES.md for`)) await rm(join(folder, entry.name), { recursive: true, force: true })
    }
    if (instanceOwnSkill(await readMetadata([folder], join(destination, 'SKILL.md')), namesFor(config.name).askingSkillName)) continue
    await mkdir(destination, { recursive: true })
    await replaceFile(join(destination, 'SKILL.md'), body)
  }
  return folders
}
