import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { PositronicConfigSchema } from '@positronic/records'
import { startChat } from '../src/chat.js'
import { questions } from '../src/install-config.js'
import { startRunPane } from '../src/run-pane.js'

it('defaults both standing pane settings to Opus 5.5 at high effort', () => {
  const parsed = PositronicConfigSchema.parse({
    name: 'nova', folder: '/tmp/nova', session: 'nova', chat: { harness: 'claude' },
    tasks: { harnesses: ['claude'] }, roots: {
      claude: '/tmp/home/.claude', cursor: '/tmp/home/.cursor', copilot: '/tmp/home/.copilot',
      codex: '/tmp/home/.codex', pi: '/tmp/home/.pi/agent', opencode: '/tmp/home/.config/opencode',
    },
    scope: { repos: ['/tmp/nova'], recall: '/tmp/nova/recall', vault: '/tmp/nova/vault' },
  })
  expect(parsed.run).toEqual({ model: 'claude-opus-5-5', effort: 'high' })
  expect(() => PositronicConfigSchema.parse({
    ...parsed, run: { model: '', effort: 'urgent' },
  })).toThrow()
})

it('writes Claude trust before chat and run workspaces open, then adopts an unnamed run pane', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'positronic-start-parity-'))
  try {
    const home = join(scratch, 'home')
    const folder = join(scratch, 'repo')
    await Promise.all([mkdir(home), mkdir(folder)])
    const claudeFile = join(home, '.claude.json')
    await writeFile(claudeFile, JSON.stringify({ oauthAccount: { accountUuid: 'fixture-account' }, projects: {} }, null, 2))
    const answers = ['nova', folder, 'claude', '', '']
    const config = await questions(async () => answers.shift()!, home)
    const chatCalls: string[][] = []
    await startChat(config, (_program, args) => {
      chatCalls.push(args)
      if (args.includes('workspace') && args.includes('list')) return '{"result":{"workspaces":[]}}'
      if (args.includes('agent') && args.includes('list')) return '{"result":{"agents":[]}}'
      if (args.includes('workspace') && args.includes('create')) {
        const saved = JSON.parse(readFileSync(claudeFile, 'utf8')) as { projects: Record<string, { hasTrustDialogAccepted?: boolean }> }
        expect(saved.projects[folder]?.hasTrustDialogAccepted).toBe(true)
        return '{"result":{"root_pane":{"pane_id":"chat-pane"}}}'
      }
      return '{}'
    }, async () => {}, async () => [], home)
    const chatStart = chatCalls.find(args => args.includes('agent') && args.includes('start'))!
    expect(chatStart).toContain('--model')
    expect(chatStart).toContain('claude-opus-5-5')
    expect(chatStart).toContain('--effort')
    expect(chatStart).toContain('high')

    const firstCalls: string[][] = []
    const firstRun = (_program: string, args: string[]): string => {
      firstCalls.push(args)
      if (args.includes('agent') && args.includes('list')) return '{"result":{"agents":[]}}'
      if (args.includes('workspace') && args.includes('list')) return '{"result":{"workspaces":[]}}'
      if (args.includes('workspace') && args.includes('create')) return '{"result":{"workspace":{"workspace_id":"run-workspace"},"root_pane":{"pane_id":"run-pane"}}}'
      return '{}'
    }
    await startRunPane(config, firstRun, home)
    const runStart = firstCalls.find(args => args.includes('agent') && args.includes('start'))!
    expect(runStart).toContain('--model')
    expect(runStart).toContain('claude-opus-5-5')
    expect(runStart).toContain('--effort')
    expect(runStart).toContain('high')

    const restartCalls: string[][] = []
    await startRunPane(config, (_program, args) => {
      restartCalls.push(args)
      if (args.includes('agent') && args.includes('list')) return '{"result":{"agents":[]}}'
      if (args.includes('workspace') && args.includes('list')) return `{"result":{"workspaces":[{"workspace_id":"run-workspace","label":"${config.name}-runner"}]}}`
      if (args.includes('pane') && args.includes('list')) return `{"result":{"panes":[{"pane_id":"run-pane","unnamed_agent":{"kind":"claude","cwd":"${folder}"}}]}}`
      return '{}'
    }, home)
    expect(restartCalls.some(args => args.includes('rename') && args.includes('run-pane') && args.includes(`${config.name}-runner`))).toBe(true)
    expect(restartCalls.some(args => args.includes('workspace') && args.includes('create'))).toBe(false)
    expect(restartCalls.some(args => args.includes('agent') && args.includes('start'))).toBe(false)
    expect(await readFile(claudeFile, 'utf8')).toContain('hasTrustDialogAccepted')
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
})

