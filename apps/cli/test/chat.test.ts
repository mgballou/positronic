import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { startChat, nextStep } from '../src/chat.js'
import { questions } from '../src/install-config.js'

test('create the derived session and start the chosen harness in the returned pane', async () => {
  const root = await mkdtemp(join(tmpdir(), 'positronic-chat-'))
  try {
    const answers = ['nova', join(root, 'instance'), 'cursor', '', '']
    const config = await questions(async () => answers.shift()!, root)
    let booted = false
    const calls: string[][] = []
    await startChat(config, (program, args) => {
      expect(program).toBe('herdr')
      expect(args.slice(0, 2)).toEqual(['--session', 'nova'])
      calls.push(args)
      if (!booted) throw new Error('session absent')
      if (args.includes('create')) return '{"result":{"root_pane":{"pane_id":"w9:p8"}}}'
      return '{"result":{"agents":[]}}'
    }, async session => { expect(session).toBe('nova'); booted = true })
    expect(calls.find(args => args.includes('create'))).toContain(config.folder)
    const create = calls.find(args => args.includes('create'))!
    expect(create.join(' ')).not.toMatch(/(?:CLAUDE_CONFIG_DIR|CODEX_HOME|CURSOR_CONFIG_DIR|COPILOT_HOME|OPENCODE_CONFIG_DIR|PI_CODING_AGENT_DIR)=/)
    await expect(access(config.roots.cursor)).rejects.toThrow()
    expect(calls.at(-1)).toEqual(['--session', 'nova', 'agent', 'start', 'nova', '--kind', 'cursor', '--pane', 'w9:p8', '--timeout', '15000', '--', '--force', '--model', 'claude-opus-5-5'])
    expect(nextStep(config)).toContain('uses cursor')
    expect(nextStep(config)).not.toContain('w9:p8')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('two integration lanes on one harness start the chat with their own config roots', async () => {
  const root = await mkdtemp(join(tmpdir(), 'positronic-chat-'))
  try {
    const answers = ['nova', join(root, 'instance'), 'claude', '', '']
    const config = await questions(async () => answers.shift()!, root)
    const integrations = ['personal', 'dayjob'].map(account => ({ name: `claude-${account}`, harness: 'claude' as const, modelFamilies: [], account, configRoots: { claude: join(root, account, 'claude') } }))
    for (const account of ['personal', 'dayjob']) {
      const accountRoot = join(root, account, 'claude')
      await mkdir(accountRoot, { recursive: true })
      await writeFile(join(accountRoot, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: account }, projects: {} }))
      const calls: string[][] = []
      await startChat({ ...config, chat: { harness: 'claude', integration: `claude-${account}` }, integrations }, (_program, args) => {
        calls.push(args)
        if (args.includes('create')) return '{"result":{"root_pane":{"pane_id":"w1:p1"}}}'
        return '{"result":{"agents":[]}}'
      }, async () => {})
      const created = calls.find(args => args.includes('create'))!
      expect(created).toContain(`CLAUDE_CONFIG_DIR=${join(root, account, 'claude')}`)
      expect(created.join(' ')).not.toContain(`CLAUDE_CONFIG_DIR=${config.roots.claude}`)
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})
