import { describe, expect, it } from 'vitest'

import { HelperStartError, sendRoutedPrompt } from '../src/helper-start.js'
import { questions } from '../../cli/src/install-config.js'

const makeConfig = async (name: string, session: string, folder: string) => {
  const answers = [name, folder, 'codex', '', '']
  const config = await questions(async () => answers.shift() ?? '', folder)
  return { ...config, session }
}

describe('daemon helper caller', () => {
  it('starts a routed helper in each busy instance session', async () => {
    const calls: { readonly session: string; readonly args: readonly string[] }[] = []
    const instances = [
      await makeConfig('nova', 'nova-sess', '/tmp/nova'),
      await makeConfig('sol', 'sol-sess', '/tmp/sol'),
    ]
    for (const config of instances) {
      const run = (_program: string, args: string[]): string => {
        calls.push({ session: args[1] ?? '', args })
        if (args[2] === 'agent' && args[3] === 'get') {
          return JSON.stringify({ result: { agent: { agent_status: 'working' } } })
        }
        if (args[2] === 'agent' && args[3] === 'list') return JSON.stringify({ result: { agents: [] } })
        if (args[2] === 'workspace' && args[3] === 'create') {
          return JSON.stringify({ result: { workspace: { workspace_id: `w-${config.name}` }, root_pane: { pane_id: `p-${config.name}` } } })
        }
        return '{}'
      }
      await sendRoutedPrompt({
        config,
        run,
        prompt: 'recover-unknown-state',
        body: `help ${config.name}`,
        task: null,
      })
      expect(calls.filter((call) => call.session === config.session).some((call) =>
        call.args.includes('agent') && call.args.includes('start'),
      )).toBe(true)
    }

    expect(calls.filter((call) => call.args.includes('--label')).map((call) => call.session)).toEqual([
      'nova-sess', 'sol-sess',
    ])
    expect(calls.every((call) => call.args.slice(0, 2).includes(call.session))).toBe(true)
  })

  it('starts each default helper without redirecting the harness home', async () => {
    const envs = new Map<string, readonly string[]>()
    const instances = [
      await makeConfig('nova', 'nova-sess', '/tmp/nova'),
      await makeConfig('sol', 'sol-sess', '/tmp/sol'),
    ]
    for (const config of instances) {
      const run = (_program: string, args: string[]): string => {
        if (args[2] === 'agent' && args[3] === 'get') return JSON.stringify({ result: { agent: { agent_status: 'working' } } })
        if (args[2] === 'agent' && args[3] === 'list') return JSON.stringify({ result: { agents: [] } })
        if (args[2] === 'workspace' && args[3] === 'create') {
          envs.set(config.name, args.flatMap((arg, index) => args[index - 1] === '--env' ? [arg] : []))
          return JSON.stringify({ result: { workspace: { workspace_id: `w-${config.name}` }, root_pane: { pane_id: `p-${config.name}` } } })
        }
        return '{}'
      }
      await sendRoutedPrompt({ config, run, prompt: 'recover-unknown-state', body: 'help', task: null })
    }

    const [nova, sol] = instances
    expect(nova?.roots.codex).not.toBe(sol?.roots.codex)
    expect(envs.get('nova')?.filter((entry) => entry.startsWith('CODEX_HOME='))).toHaveLength(0)
    expect(envs.get('sol')?.filter((entry) => entry.startsWith('CODEX_HOME='))).toHaveLength(0)
  })

  it('keeps an explicit integration root for a second helper account', async () => {
    const base = await makeConfig('nova', 'nova-sess', '/tmp/nova')
    const root = '/tmp/second-codex-account'
    const config = {
      ...base,
      chat: { harness: 'codex' as const, integration: 'second' },
      integrations: [{ name: 'second', harness: 'codex' as const, modelFamilies: [], configRoots: { codex: root } }],
    }
    let env: string[] = []
    const run = (_program: string, args: string[]): string => {
      if (args[2] === 'agent' && args[3] === 'get') return JSON.stringify({ result: { agent: { agent_status: 'working' } } })
      if (args[2] === 'agent' && args[3] === 'list') return JSON.stringify({ result: { agents: [] } })
      if (args[2] === 'workspace' && args[3] === 'create') {
        env = args.flatMap((arg, index) => args[index - 1] === '--env' ? [arg] : [])
        return JSON.stringify({ result: { workspace: { workspace_id: 'w-nova' }, root_pane: { pane_id: 'p-nova' } } })
      }
      return '{}'
    }
    await sendRoutedPrompt({ config, run, prompt: 'recover-unknown-state', body: 'help', task: null })
    expect(env).toContain(`CODEX_HOME=${root}`)
  })

})

describe('daemon helper launch failures', () => {
  it('closes the helper workspace when Herdr omits its root pane', async () => {
    const config = await makeConfig('nova', 'nova-sess', '/tmp/nova')
    const calls: string[][] = []
    const run = (_program: string, args: string[]): string => {
      calls.push(args)
      if (args[2] === 'agent' && args[3] === 'get') return JSON.stringify({ result: { agent: { agent_status: 'working' } } })
      if (args[2] === 'agent' && args[3] === 'list') return JSON.stringify({ result: { agents: [] } })
      if (args[2] === 'workspace' && args[3] === 'create') return JSON.stringify({ result: { workspace: { workspace_id: 'w-nova' } } })
      return '{}'
    }

    await expect(sendRoutedPrompt({ config, run, prompt: 'recover-unknown-state', body: 'help', task: null }))
      .rejects.toThrow('root pane')
    expect(calls.some((args) => args[2] === 'workspace' && args[3] === 'close' && args[4] === 'w-nova')).toBe(true)
  })

  it('names the helper, not the assistant, when a helper launch fails', async () => {
    const config = await makeConfig('nova', 'nova-sess', '/tmp/nova')
    const run = (_program: string, args: string[]): string => {
      if (args[2] === 'agent' && args[3] === 'get') return JSON.stringify({ result: { agent: { agent_status: 'working' } } })
      if (args[2] === 'agent' && args[3] === 'list') return JSON.stringify({ result: { agents: [] } })
      if (args[2] === 'workspace' && args[3] === 'create') {
        return JSON.stringify({ result: { workspace: { workspace_id: 'w-nova' }, root_pane: { pane_id: 'p-nova' } } })
      }
      if (args[2] === 'agent' && args[3] === 'start') throw new Error('harness refused to start')
      return '{}'
    }

    const failure = await sendRoutedPrompt({ config, run, prompt: 'recover-unknown-state', body: 'help', task: null })
      .then(() => undefined, (error: unknown) => error)
    expect(failure).toBeInstanceOf(HelperStartError)
    expect((failure as HelperStartError).message).toBe('harness refused to start')
    expect((failure as HelperStartError).helper).not.toBe(config.name)
    expect((failure as HelperStartError).helper.startsWith(config.name)).toBe(true)
  })

})

describe('daemon helper reuse and idle delivery', () => {
  it('prompts a helper that already exists without opening another workspace', async () => {
    const config = await makeConfig('nova', 'nova-sess', '/tmp/nova')
    let helper = ''
    await sendRoutedPrompt({
      config,
      prompt: 'recover-unknown-state',
      body: 'first',
      task: null,
      run: (_program, args) => {
        if (args[2] === 'agent' && args[3] === 'get') return JSON.stringify({ result: { agent: { agent_status: 'working' } } })
        if (args[2] === 'agent' && args[3] === 'list') return JSON.stringify({ result: { agents: [] } })
        if (args[2] === 'workspace' && args[3] === 'create') {
          return JSON.stringify({ result: { workspace: { workspace_id: 'w-nova' }, root_pane: { pane_id: 'p-nova' } } })
        }
        if (args[2] === 'agent' && args[3] === 'start') helper = args[4] ?? ''
        return '{}'
      },
    })
    const calls: string[][] = []
    const target = await sendRoutedPrompt({
      config,
      prompt: 'recover-unknown-state',
      body: 'second',
      task: null,
      run: (_program, args) => {
        calls.push(args)
        if (args[2] === 'agent' && args[3] === 'get') return JSON.stringify({ result: { agent: { agent_status: 'working' } } })
        if (args[2] === 'agent' && args[3] === 'list') return JSON.stringify({ result: { agents: [{ name: helper }] } })
        return '{}'
      },
    })

    expect(helper).not.toBe('')
    expect(target).toBe(helper)
    expect(calls.some((args) => args[2] === 'workspace' && args[3] === 'create')).toBe(false)
    expect(calls.some((args) => args[2] === 'agent' && args[3] === 'start')).toBe(false)
    expect(calls.some((args) => args[2] === 'agent' && args[3] === 'prompt' && args[4] === helper && args[5] === 'second')).toBe(true)
  })

  it('delivers to the run pane without opening a helper when it is idle', async () => {
    const config = await makeConfig('nova', 'nova-sess', '/tmp/nova')
    const calls: string[][] = []
    const run = (_program: string, args: string[]): string => {
      calls.push(args)
      if (args[2] === 'agent' && args[3] === 'get') {
        return JSON.stringify({ result: { agent: { agent_status: 'idle' } } })
      }
      return '{}'
    }

    await sendRoutedPrompt({ config, run, prompt: 'recover-unknown-state', body: 'help', task: null })

    expect(calls.some((args) => args[2] === 'agent' && args[3] === 'start')).toBe(false)
    // The daemon's prompts land in the run pane; the person's chat (`config.name`) is not interrupted.
    expect(calls.some((args) => args[2] === 'agent' && args[3] === 'get' && args[4] === `${config.name}-runner`)).toBe(true)
    expect(calls.some((args) => args[2] === 'agent' && args[3] === 'prompt' && args[4] === `${config.name}-runner`)).toBe(true)
    expect(calls.some((args) => args[2] === 'agent' && args[3] === 'prompt' && args[4] === config.name)).toBe(false)
  })
})
