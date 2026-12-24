import { createHash } from 'node:crypto'
import { lstat, mkdir, readdir, rm, rmdir, stat } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { readMetadata, replaceFile } from '@positronic/runtime'
import { HARNESSES, harnessRoot } from './install-config.js'
import type { InstallConfig } from './install-config.js'
import type { Env } from './control.js'
import { machineConfig } from './machine.js'
import { releaseRoot } from './install-release.js'
import { namesFor } from '../../../packages/deciding/src/names.js'
import { isEarlierAskingSkill, renderAskingSkill } from '../../../packages/deciding/src/ask-route.js'
import { renderRolesSkill, rolesSkillName } from '../../../packages/deciding/src/roles.js'

export async function skillFolders(config: InstallConfig, home: string, env: Env = {}): Promise<string[]> {
  const machine = await machineConfig(home, env)
  const configuredRoots = [...HARNESSES.map(harness => harnessRoot(config, harness, home)),
    ...(config.integrations ?? []).flatMap(integration => HARNESSES.flatMap(harness =>
      integration.configRoots?.[harness] === undefined ? [] : [harnessRoot(config, harness, home, integration.name)]))]
  const folders = [join(home, '.agents/skills'),
    ...configuredRoots.map(root => join(root, 'skills'))]
  return [...new Set(folders.map(folder => resolve(folder)))].filter(folder => !machine.skipSkillFolders.map(value => resolve(value)).includes(folder))
}

/** Beside each skill Positronic writes: the digest of what it wrote, so a later edit shows. */
const SHIPPED = '.shipped-sha256'
const digest = (text: string): string => `${createHash('sha256').update(text).digest('hex')}\n`

type Installed = { readonly text: string | null; readonly mark: string | null }
const installed = async (folder: string, skillName: string): Promise<Installed> => ({
  text: await readMetadata([folder], join(folder, skillName, 'SKILL.md')),
  mark: await readMetadata([folder], join(folder, skillName, SHIPPED)),
})

/** A skill somebody linked in from elsewhere is theirs: nothing is read or written through the link. */
export const linked = async (folder: string, skillName: string): Promise<boolean> => {
  for (const path of [join(folder, skillName), join(folder, skillName, 'SKILL.md')]) {
    if ((await lstat(path).catch(() => null))?.isSymbolicLink()) return true
  }
  return false
}

/** A skill every instance gets, under a folder named for the instance. */
type Shipped = {
  readonly prefix: string
  readonly template: string
  /** What a person calls it, in a message about it. */
  readonly label: string
  readonly missing: string
  readonly name: (instance: string) => string
  readonly render: (template: string, config: InstallConfig) => string
  /** A copy an earlier release wrote before it recorded a digest. */
  readonly earlier?: (text: string, config: InstallConfig) => boolean
}

const ASKING: Shipped = {
  prefix: 'asking-', template: 'asking-instance', label: 'contact skill', missing: 'asking skill',
  name: instance => namesFor(instance).askingSkillName, render: renderAskingSkill, earlier: isEarlierAskingSkill,
}
const ROLES: Shipped = {
  prefix: 'roles-', template: 'roles-instance', label: 'role contract', missing: 'role contract',
  name: rolesSkillName, render: renderRolesSkill,
}

/** Whether the skill is still exactly what a release wrote. Anything else is the instance's own. */
const untouched = (skill: Installed, shipped: Shipped, config: InstallConfig): boolean =>
  skill.text !== null && (skill.mark === digest(skill.text) || shipped.earlier?.(skill.text, config) === true)

const labelOf = (path: string): string => basename(dirname(path)).startsWith(ROLES.prefix) ? ROLES.label : ASKING.label

export const keptSkills = (kept: readonly string[]): string =>
  kept.map(path => `Kept your changed ${labelOf(path)}: ${path}\n`).join('')

/** Doctor's question: the skill is there, and one Positronic still owns names the current session. */
export async function askingSkillOk(folder: string, config: InstallConfig): Promise<boolean> {
  const skillName = namesFor(config.name).askingSkillName
  if (await linked(folder, skillName)) return (await stat(join(folder, skillName, 'SKILL.md')).catch(() => null))?.isFile() === true
  const skill = await installed(folder, skillName)
  if (!skill.text?.includes(`name: ${skillName}`)) return false
  return !untouched(skill, ASKING, config) || skill.text.includes(`--session ${config.session}`)
}

/**
 * Write the instance's asking skill and role contract into every harness's skill
 * folder. A copy somebody changed or wrote by hand is left as it is and named in
 * `kept`.
 */
export async function writeSkills(
  config: InstallConfig, home: string, env: Env = {}, packaged = releaseRoot(), kept: string[] = [],
): Promise<string[]> {
  // Read every template first, so an incomplete release writes nothing.
  const skills: { readonly shipped: Shipped; readonly body: string }[] = []
  for (const shipped of [ASKING, ROLES]) {
    const source = await readMetadata([packaged], join(packaged, 'skills', shipped.template, 'SKILL.md'))
    if (source === null) throw new Error(`Release ${shipped.missing} missing; fix: reinstall the release package`)
    skills.push({ shipped, body: shipped.render(source, config) })
  }
  const folders = await skillFolders(config, home, env)
  for (const folder of folders) {
    await mkdir(folder, { recursive: true })
    for (const { shipped, body } of skills) await writeSkill(folder, config, shipped, body, kept)
  }
  return folders
}

async function writeSkill(
  folder: string, config: InstallConfig, shipped: Shipped, body: string, kept: string[],
): Promise<void> {
  const skillName = shipped.name(config.name)
  // A skill this instance had under an earlier name goes, unless somebody changed it.
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith(shipped.prefix) || entry.name === skillName) continue
    if (await linked(folder, entry.name)) continue
    const old = await installed(folder, entry.name)
    if (!old.text?.includes(`Read ${config.folder}/CAPABILITIES.md for`)) continue
    if (!untouched(old, shipped, { ...config, name: entry.name.slice(shipped.prefix.length) })) {
      kept.push(join(folder, entry.name, 'SKILL.md'))
      continue
    }
    for (const file of ['SKILL.md', SHIPPED]) await rm(join(folder, entry.name, file), { force: true })
    // Files somebody added beside the skill keep their folder.
    await rmdir(join(folder, entry.name)).catch(() => undefined)
  }
  const destination = join(folder, skillName)
  if (await linked(folder, skillName)) {
    kept.push(join(destination, 'SKILL.md'))
    return
  }
  const current = await installed(folder, skillName)
  if (current.text !== null && current.text !== body && !untouched(current, shipped, config)) {
    kept.push(join(destination, 'SKILL.md'))
    return
  }
  await mkdir(destination, { recursive: true })
  if (current.text !== body) await replaceFile(join(destination, 'SKILL.md'), body)
  if (current.mark !== digest(body)) await replaceFile(join(destination, SHIPPED), digest(body))
}
