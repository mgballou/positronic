import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { expect, test } from 'vitest'
import { PositronicConfigSchema } from '@positronic/records'
import { instanceFolder, questions, readConfig, writeConfig } from '../src/install-config.js'

test('exactly five questions, separate harness choices and silent seeds, lanes default none', async () => {
  const answers = ['nova', '/tmp/unusual-instance', 'cursor', 'copilot,claude', '']
  const prompts: string[] = []
  const config = await questions(async prompt => { prompts.push(prompt); return answers.shift()! }, '/tmp/scratch-home')
  expect(prompts).toHaveLength(5)
  expect(prompts.join(' ')).not.toMatch(/rate|ceiling|pane|session/)
  expect(config.chat.harness).toBe('cursor')
  expect(config.tasks.harnesses).toEqual(['copilot', 'claude'])
  expect(config.lanes).toEqual([])
  expect(config.seeds).toEqual({ rate: 1, ceiling: 85 })
  expect(config.roots).toMatchObject({ claude: '/tmp/scratch-home/.claude', codex: '/tmp/scratch-home/.codex', pi: '/tmp/scratch-home/.pi/agent' })
  expect(Object.values(config.roots).every(root => !root.includes('/.config/positronic/'))).toBe(true)
  expect(PositronicConfigSchema.safeParse(config).success).toBe(true)
})

test('task default follows the chosen chat harness and explicit lanes are parsed', async () => {
  const answers = ['nova', '/tmp/nova', 'codex', '', 'night@23:00-07:00']
  const config = await questions(async () => answers.shift()!, '/tmp/home')
  expect(config.tasks.harnesses).toEqual(['codex'])
  expect(config.lanes).toEqual([{ name: 'night', at: '23:00', until: '07:00', on: true }])
})

test('a relative folder names the caller\'s directory and a blank folder is refused', async () => {
  const root = await mkdtemp(join(tmpdir(), 'positronic-relative-folder-'))
  try {
    const answers = ['nova', join(root, 'instance'), 'codex', '', '']
    const config = await questions(async () => answers.shift()!, join(root, 'home'))
    await mkdir(config.folder)
    await writeConfig(config)
    const near = relative(process.cwd(), config.folder)
    expect(near.startsWith('/')).toBe(false)
    for (const given of [near, `${near}/`]) {
      expect(instanceFolder(given)).toBe(config.folder)
      expect(await readConfig(given)).toEqual(await readConfig(config.folder))
    }
    for (const blank of ['', '  ']) {
      expect(() => instanceFolder(blank)).toThrow('Folder is blank; fix: pass --folder <instance folder>')
      await expect(readConfig(blank)).rejects.toThrow('Folder is blank; fix:')
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})
