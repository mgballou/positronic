import { execFileSync } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { contactCommand } from '../../../apps/cli/src/contact-command.js'
import { validateConfig } from '../../../apps/cli/src/config-validation.js'
import { questions, writeConfig } from '../../../apps/cli/src/install-config.js'
import type { InstallConfig } from '../../../apps/cli/src/install-config.js'
import { askingSkillOk, writeSkills } from '../../../apps/cli/src/skills.js'
import { upgrade } from '../../../apps/cli/src/upgrade.js'
import { chatDraft, renderAskingSkill, whyAskRouteInvalid } from '../src/ask-route.js'

const REPO = resolve(import.meta.dirname, '../../..')
const ROUTE = ['python3', '~/tools/ask.py', 'report', '--kind', '{kind}', '--from', '{sender}', '--text', '{text}']

const folders: string[] = []
afterEach(async () => { for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true }) })

/** A scratch home, an instance config in it, and a copy of the release this checkout would ship. */
async function scratch(harness = 'claude'): Promise<{ home: string; config: InstallConfig; pkg: string }> {
  const home = await mkdtemp(join(tmpdir(), 'positronic-ask-route-'))
  folders.push(home)
  const answers = ['nova', join(home, 'instance'), harness, '', 'none']
  const config = await questions(async () => answers.shift()!, home)
  const pkg = join(home, 'package')
  await mkdir(join(pkg, 'bin'), { recursive: true })
  await mkdir(join(pkg, 'engine'))
  await writeFile(join(pkg, 'bin/positronic.mjs'), '#!/usr/bin/env node\n')
  await writeFile(join(pkg, 'package.json'), '{"version":"0.1.0"}')
  await cp(join(REPO, 'skills'), join(pkg, 'skills'), { recursive: true })
  await cp(join(REPO, 'skeleton'), join(pkg, 'skeleton'), { recursive: true })
  await mkdir(config.folder)
  await writeConfig(config)
  return { home, config, pkg }
}

const skillPath = (home: string, name = 'nova'): string => join(home, '.agents/skills', `asking-${name}`, 'SKILL.md')
const shellBlock = (skill: string): string => /```(?:ba)?sh\n([\s\S]*?)```/.exec(skill)?.[1] ?? ''

/** Every file under the skill folders, with its bytes and modification time. */
async function snapshot(root: string): Promise<Record<string, string>> {
  const found: Record<string, string> = {}
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.parentPath.includes('/skills/asking-')) continue
    const path = join(entry.parentPath, entry.name)
    found[path] = `${(await stat(path)).mtimeMs} ${await readFile(path, 'utf8')}`
  }
  return found
}

/** The skill Positronic shipped before it recorded a digest of what it wrote. */
const earlierSkill = (folder: string): string => `---
name: asking-nova
description: Ask nova about its decisions, requirements, or declared instance scope before rediscovering them.
---

Read ${folder}/CAPABILITIES.md for the instance's current abilities and scope.
Send one concise, self-contained question to its chat in its own session:

\`\`\`sh
herdr --session nova agent prompt nova '<question>' --wait --timeout 60000
\`\`\`

Quote the question as a shell argument. Read the reply with
\`herdr --session nova agent read nova --source recent-unwrapped --lines 80\`.
If the pane is blocked or unavailable, report that condition; a timeout is not
evidence that the question was not delivered. Avoid duplicate submissions.
`

describe('declaring the route', () => {
  it('accepts an argument list that holds all three slots', async () => {
    const { config } = await scratch()
    expect(validateConfig({ ...config, askRoute: ROUTE }).askRoute).toEqual(ROUTE)
    expect(whyAskRouteInvalid(['send', '--to={sender}', '{kind}:{text}'])).toBeNull()
  })

  it.each([
    ['a plain string', 'send {sender} {kind} {text}'],
    ['an empty list', []],
    ['an empty program', ['', '{sender}', '{kind}', '{text}']],
    ['a slot as the program', ['{text}', '{sender}', '{kind}']],
    ['no sender slot', ['send', '{kind}', '{text}']],
    ['no kind slot', ['send', '{sender}', '{text}']],
    ['no text slot', ['send', '{sender}', '{kind}']],
    ['a number among the arguments', ['send', '{sender}', '{kind}', '{text}', 3]],
    ['a line break in an argument', ['send', '{sender}', '{kind}', '{text}', 'a\nb']],
  ])('refuses %s and names the key', async (_label, askRoute) => {
    const { config } = await scratch()
    expect(() => validateConfig({ ...config, askRoute })).toThrow(/Invalid askRoute/)
  })
})

describe('the generated skill', () => {
  it('runs the declared route with the three slots and no herdr prompt line', async () => {
    const { home, config, pkg } = await scratch()
    await writeSkills({ ...config, askRoute: ROUTE }, home, {}, pkg)
    const skill = await readFile(skillPath(home), 'utf8')
    expect(skill).toContain(`python3 "$HOME"/tools/ask.py report --kind "$KIND" --from "$HERDR_PANE_ID" --text "$MESSAGE"`)
    expect(skill).not.toMatch(/agent prompt|positronic contact/)
  })

  it('with no route, sends through the contact command and shows no prompt line at all', async () => {
    const { home, config, pkg } = await scratch()
    await writeSkills(config, home, {}, pkg)
    const skill = await readFile(skillPath(home), 'utf8')
    expect(shellBlock(skill)).toContain(`positronic contact --folder ${config.folder} --kind "$KIND" --from "$HERDR_PANE_ID" --text="$MESSAGE"`)
    expect(skill).not.toContain('agent prompt')
    expect(skill).not.toMatch(/@[A-Z]+@/)
    for (const kind of ['needs-info', 'blocked', 'done']) expect(skill).toContain(`\`${kind}\``)
    expect(skill).toContain('progress notes')
    expect(skill).toContain('sentinel')
  })

  it('keeps inherited property names literal in a route', () => {
    const skill = renderAskingSkill('@SEND@', {
      name: 'nova', session: 'nova', folder: '/instance',
      askRoute: ['send', 'constructor', 'toString', '{sender}', '{kind}', '{text}'],
    })
    expect(skill).toContain('send constructor toString "$HERDR_PANE_ID" "$KIND" "$MESSAGE"')
  })

  it('hands quotes, dollars and backticks to the route as one argument, unchanged', async () => {
    const { config, pkg } = await scratch()
    const template = await readFile(join(pkg, 'skills/asking-instance/SKILL.md'), 'utf8')
    const skill = renderAskingSkill(template, { ...config, askRoute: ['printf', '%s\\0', '{sender}', '{kind}', '{text}'] })
    const message = `it's "done"\n$(echo no) \`echo no\` $HOME; echo no`
    const shell = /```(bash|sh)\n/.exec(skill)![1]!
    const out = execFileSync(shell, ['-c', shellBlock(skill).replace('<your message>', () => message)], {
      encoding: 'utf8', env: { HERDR_PANE_ID: 'w1:p2', PATH: process.env['PATH'] }, timeout: 10000,
    })
    expect(out.split('\0')).toEqual(['w1:p2', 'needs-info', `${message}\n`, ''])
  })

  it('ships no generic skill that types a bare prompt', async () => {
    expect(await readFile(join(REPO, 'skills/asking-positronic/SKILL.md'), 'utf8')).not.toContain('agent prompt')
  })
})

describe("keeping an instance's own changes", () => {
  it('changes no file on a second install', async () => {
    const { home, config, pkg } = await scratch()
    await writeSkills({ ...config, askRoute: ROUTE }, home, {}, pkg)
    const first = await snapshot(home)
    expect(Object.keys(first).length).toBeGreaterThan(0)
    const kept: string[] = []
    await writeSkills({ ...config, askRoute: ROUTE }, home, {}, pkg, kept)
    expect(await snapshot(home)).toEqual(first)
    expect(kept).toEqual([])
  })

  it('refreshes an unchanged skill on upgrade and keeps the route', async () => {
    const { home, config, pkg } = await scratch()
    await writeConfig({ ...config, askRoute: ROUTE })
    await upgrade(config.folder, home, {}, true, pkg, () => '{}')
    const template = join(pkg, 'skills/asking-instance/SKILL.md')
    await writeFile(template, `${await readFile(template, 'utf8')}\nA line from the next release.\n`)
    const result = await upgrade(config.folder, home, {}, true, pkg, () => '{}')
    const skill = await readFile(skillPath(home), 'utf8')
    expect(skill).toContain('A line from the next release.')
    expect(skill).toContain('tools/ask.py report')
    expect(result.stdout).not.toContain('Kept')
  }, 30000)

  it('keeps a changed skill on upgrade and says which one', async () => {
    const { home, config, pkg } = await scratch()
    await upgrade(config.folder, home, {}, true, pkg, () => '{}')
    const changed = `${await readFile(skillPath(home), 'utf8')}\nMy own rule.\n`
    await writeFile(skillPath(home), changed)
    await writeConfig({ ...(JSON.parse(await readFile(join(config.folder, 'positronic.config.json'), 'utf8')) as InstallConfig), askRoute: ROUTE })
    const result = await upgrade(config.folder, home, {}, true, pkg, () => '{}')
    expect(await readFile(skillPath(home), 'utf8')).toBe(changed)
    expect(result.stdout).toContain(`Kept your changed contact skill: ${skillPath(home)}`)
    expect(await readFile(join(config.roots.claude, 'skills/asking-nova/SKILL.md'), 'utf8')).toContain('tools/ask.py report')
  }, 30000)

  it('leaves a hand-written skill alone', async () => {
    const { home, config, pkg } = await scratch()
    const own = '---\nname: asking-nova\ndescription: Our own route.\n---\n\nRun our script.\n'
    await mkdir(dirname(skillPath(home)), { recursive: true })
    await writeFile(skillPath(home), own)
    const kept: string[] = []
    await writeSkills(config, home, {}, pkg, kept)
    expect(await readFile(skillPath(home), 'utf8')).toBe(own)
    expect(kept).toEqual([skillPath(home)])
    expect(await askingSkillOk(join(home, '.agents/skills'), config)).toBe(true)
  })

  it('leaves a skill linked in from elsewhere alone', async () => {
    const { home, config, pkg } = await scratch()
    const own = '---\nname: asking-nova\ndescription: Kept in my own repository.\n---\n'
    const mine = join(home, 'my-repo/asking-nova')
    await mkdir(mine, { recursive: true })
    await writeFile(join(mine, 'SKILL.md'), own)
    await mkdir(join(home, '.agents/skills'), { recursive: true })
    await symlink(mine, dirname(skillPath(home)))
    const kept: string[] = []
    await writeSkills(config, home, {}, pkg, kept)
    expect(await readFile(join(mine, 'SKILL.md'), 'utf8')).toBe(own)
    expect(await readdir(mine)).toEqual(['SKILL.md'])
    expect(kept).toEqual([skillPath(home)])
    expect(await askingSkillOk(join(home, '.agents/skills'), config)).toBe(true)
  })

})

describe('skills already on disk under the old shape or an old name', () => {
  it.each(['session', 'folder'])('keeps an earlier skill with only the %s edited', async field => {
    const { home, config, pkg } = await scratch()
    const edited = field === 'session'
      ? earlierSkill(config.folder).replaceAll('--session nova', '--session other')
      : earlierSkill(join(home, 'elsewhere'))
    await mkdir(dirname(skillPath(home)), { recursive: true })
    await writeFile(skillPath(home), edited)
    await writeSkills(config, home, {}, pkg)
    expect(await readFile(skillPath(home), 'utf8')).toBe(edited)
  })

  it('skips a sibling whose skill file links outside the skills folder', async () => {
    const { home, config, pkg } = await scratch()
    const sibling = skillPath(home, 'other')
    await mkdir(dirname(sibling), { recursive: true })
    const external = join(home, 'external.md')
    await writeFile(external, 'personal skill')
    await symlink(external, sibling)
    await writeSkills(config, home, {}, pkg)
    expect(await readFile(sibling, 'utf8')).toBe('personal skill')
    expect(await readFile(skillPath(home), 'utf8')).toContain('positronic contact')
  })

  it('refreshes an untouched copy of the earlier shipped skill, which typed bare questions', async () => {
    const { home, config, pkg } = await scratch()
    await mkdir(dirname(skillPath(home)), { recursive: true })
    await writeFile(skillPath(home), earlierSkill(config.folder))
    await writeSkills(config, home, {}, pkg)
    expect(await readFile(skillPath(home), 'utf8')).not.toContain('agent prompt')
  })

  it('keeps an edited copy of the earlier shipped skill', async () => {
    const { home, config, pkg } = await scratch()
    const edited = earlierSkill(config.folder).replace('Avoid duplicate submissions.', 'Ask in French.')
    await mkdir(dirname(skillPath(home)), { recursive: true })
    await writeFile(skillPath(home), edited)
    await writeSkills(config, home, {}, pkg)
    expect(await readFile(skillPath(home), 'utf8')).toBe(edited)
  })

  it('on a rename removes the unchanged old skill and keeps a changed one', async () => {
    const { home, config, pkg } = await scratch()
    await writeSkills(config, home, {}, pkg)
    const changed = `${await readFile(skillPath(home), 'utf8')}\nMy own rule.\n`
    await writeFile(skillPath(home), changed)
    const kept: string[] = []
    await writeSkills({ ...config, name: 'vega' }, home, {}, pkg, kept)
    expect(await readFile(skillPath(home), 'utf8')).toBe(changed)
    expect(kept).toEqual([skillPath(home)])
    await expect(readFile(join(config.roots.claude, 'skills/asking-nova/SKILL.md'))).rejects.toMatchObject({ code: 'ENOENT' })
  })
})

const RULE = '─'.repeat(40)
const claudeScreen = (box: string): string => `● Earlier reply\r\n\r\n${RULE}\r\n\x1b[0m\x1b[38;2;153;153;153m❯\xa0\x1b[0m${box}\r\n${RULE}\r\n  status line`
const codexScreen = (box: string): string => `› an earlier question\n\n• Done\n\n› ${box}\n\n  model · 82% left`
const agyScreen = (box: string): string => `output\n${RULE}\n> ${box}\n${RULE}\nHydrogen high · ctx 3%`
const suggestion = '\x1b[0m\x1b[2mTry "fix the tests"\x1b[0m'

describe('reading the chat input box', () => {
  it.each([
    ['claude', claudeScreen(''), ''],
    ['claude', claudeScreen(suggestion), ''],
    ['claude', claudeScreen('half a thou'), 'half a thou'],
    ['claude', claudeScreen('first\r\n  second'), 'first\nsecond'],
    ['codex', codexScreen('\x1b[2mAsk Codex to do anything\x1b[22m'), ''],
    ['codex', codexScreen('half a thou'), 'half a thou'],
    ['agy', agyScreen(''), ''],
    ['agy', agyScreen('half a thou'), 'half a thou'],
  ])('reads the %s box', (harness, screen, draft) => {
    expect(chatDraft(harness, screen)).toBe(draft)
  })

  it('does not call a Codex box empty when its first row is blank and no placeholder shows', () => {
    expect(chatDraft('codex', '› \n\n  typed after a blank line\n\n  model · 82% left')).toBeNull()
  })

  it('says it cannot read a screen with no box, or a harness it does not know', () => {
    expect(chatDraft('claude', 'Do you want to proceed?\n ❯ 1. Yes')).toBeNull()
    expect(chatDraft('claude', `${RULE}\n! ls\n${RULE}`)).toBeNull()
    expect(chatDraft('cursor', claudeScreen(''))).toBeNull()
  })
})

type Chat = { failFirstPrompt?: boolean; status?: string; screens: string[] }

/** A herdr that shows each screen in turn, then repeats the last, and records what it was told to type. */
function fakeHerdr(chat: Chat): { run: (program: string, args: string[]) => string; typed: string[][]; reads: () => number } {
  const typed: string[][] = []
  let reads = 0
  let failPrompt = chat.failFirstPrompt
  return {
    typed,
    reads: () => reads,
    run: (_program, args) => {
      if (args.includes('get')) return JSON.stringify({ result: { agent: { agent_status: chat.status ?? 'idle' } } })
      if (args.includes('read')) return chat.screens[Math.min(reads++, chat.screens.length - 1)]!
      if (failPrompt) {
        failPrompt = false
        throw new Error('session unavailable')
      }
      typed.push(args)
      return '{}'
    },
  }
}

/** One `contact` run against a fake chat, on a clock the test owns. */
const send = async (chat: Chat, options: { harness?: string; kind?: string; from?: string; text?: string; wait?: number } = {}) => {
  const { config } = await scratch(options.harness)
  const herdr = fakeHerdr(chat)
  let clock = 0
  const deps = {
    env: { HERDR_SOCKET_PATH: '/run/x/sessions/work/herdr.sock' }, run: herdr.run,
    sleep: async (ms: number) => { clock += ms }, now: () => clock,
  }
  const argv = ['--folder', config.folder, '--kind', options.kind ?? 'needs-info', '--from', options.from ?? 'w1:p2',
    `--text=${options.text ?? "-- is the build's gate green?"}`]
  if (options.wait !== undefined) argv.push('--wait', String(options.wait))
  const result = await contactCommand(argv, deps)
  const inbox = join(config.folder, 'contact-inbox')
  const notes = (await readdir(inbox).catch(() => [] as string[])).filter(name => name.endsWith('.md'))
  return { result, herdr, inbox, notes, argv, deps }
}

describe('contact timing', () => {
  it('checks status again when work starts between looks', async () => {
    let checks = 0
    const { result, herdr } = await send({
      get status() { return checks++ === 0 ? 'idle' : 'working' },
      screens: [claudeScreen('')],
    })
    expect(result.code).toBe(75)
    expect(result.stderr).toContain('working')
    expect(herdr.typed).toEqual([])
  })

  it.each(['half', ''])('stops at the deadline with initial input "%s"', async box => {
    const { result, herdr, notes, deps } = await send({ screens: [claudeScreen(box), claudeScreen('')] }, { wait: 1 })
    expect(result.code).toBe(75)
    expect(notes).toHaveLength(1)
    expect(herdr.typed).toEqual([])
    expect(herdr.reads()).toBe(1)
    expect(deps.now()).toBe(1_000)
  })

  it('checks again after a transient prompt failure', async () => {
    const { result, herdr, deps } = await send({ screens: [claudeScreen('')], failFirstPrompt: true })
    expect(result.code).toBe(0)
    expect(herdr.reads()).toBe(4)
    expect(deps.now()).toBe(8_000)
    expect(herdr.typed).toHaveLength(1)
  })
})

describe('positronic contact', () => {
  it('saves the message and types one labeled pointer, never the message itself', async () => {
    const { result, herdr, inbox, notes } = await send({ screens: [claudeScreen('')] })
    expect(result).toMatchObject({ code: 0, stderr: '' })
    expect(notes).toHaveLength(1)
    const note = await readFile(join(inbox, notes[0]!), 'utf8')
    expect(note).toContain("-- is the build's gate green?")
    expect(note).toContain('from: w1:p2')
    expect(await readFile(join(inbox, '.gitignore'), 'utf8')).toBe('*\n')
    expect(herdr.typed).toHaveLength(1)
    expect(herdr.typed[0]!.slice(0, 5)).toEqual(['--session', 'nova', 'agent', 'prompt', 'nova'])
    expect(herdr.typed[0]![5]).toBe(`from w1:p2 in work (an agent, not the person): needs-info. Answer its question in ${join(inbox, notes[0]!)}`)
  })

  it.each([
    ['blocked', 'It needs your action; see '],
    ['done', 'Its final report is '],
  ])('says in the typed line and the copy that an agent sent a %s message', async (kind, ask) => {
    const { herdr, inbox, notes } = await send({ screens: [claudeScreen('')] }, { kind })
    expect(herdr.typed[0]![5]).toBe(`from w1:p2 in work (an agent, not the person): ${kind}. ${ask}${join(inbox, notes[0]!)}`)
    expect(await readFile(join(inbox, notes[0]!), 'utf8')).toContain('An agent sent this, not the person.')
  })

  it('waits out a draft and then delivers', async () => {
    const { result, herdr } = await send({ screens: [claudeScreen('half'), claudeScreen('half a thou'), claudeScreen('')] })
    expect(result.code).toBe(0)
    expect(herdr.reads()).toBeGreaterThanOrEqual(4)
    expect(herdr.typed).toHaveLength(1)
  })

  it('types nothing when the draft appears between the two looks', async () => {
    const { herdr } = await send({ screens: [claudeScreen(''), claudeScreen('h')] })
    expect(herdr.typed).toEqual([])
  })

  it.each([
    ['a draft that stays', { screens: [claudeScreen('half')] }, 'draft'],
    ['a working chat', { status: 'working', screens: [claudeScreen('')] }, 'working'],
    ['a chat with a dialog open', { status: 'blocked', screens: [claudeScreen('')] }, 'blocked'],
  ])('keeps the saved copy and types nothing for %s', async (_label, chat, why) => {
    const { result, herdr, notes } = await send(chat)
    expect(result.code).toBe(75)
    expect(result.stderr).toContain(why)
    expect(result.stderr).toContain(notes[0]!)
    expect(herdr.typed).toEqual([])
  })

  it('reuses the saved copy when the same message is sent again', async () => {
    const first = await send({ screens: [claudeScreen('half')] })
    await contactCommand(first.argv, first.deps)
    expect(await readdir(first.inbox)).toHaveLength(2)
  })

  it('never types into a chat whose input box it cannot read, and says how to fix that', async () => {
    const { result, herdr, notes } = await send({ screens: ['anything'] }, { harness: 'cursor' })
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('askRoute')
    expect(notes).toHaveLength(1)
    expect(herdr.typed).toEqual([])
  })

  it.each([
    ['a progress kind', { kind: 'progress' }],
    ['no sender', { from: '' }],
    ['a sender holding a line break', { from: 'w1\np2' }],
    ['an empty message', { text: '  \n' }],
  ])('refuses %s without saving or typing', async (_label, options) => {
    const { result, herdr, notes } = await send({ screens: [claudeScreen('')] }, options)
    expect(result.code).toBe(2)
    expect(notes).toEqual([])
    expect(herdr.typed).toEqual([])
  })
})
