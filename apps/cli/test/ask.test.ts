import { chmod, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { readAsk, repository } from '@positronic/runtime'
import { askCommand } from '../src/ask-command.js'
import { init } from '../src/install.js'
import { readInstanceList } from '../src/instance-list.js'
import { installFixture } from './install-fixture.js'

const askFixture = async () => {
  const fixture = await installFixture()
  const env = {
    HOME: fixture.home,
    XDG_CONFIG_HOME: join(fixture.home, '.config'),
    XDG_STATE_HOME: join(fixture.home, '.local/state'),
  }
  const folders = new Map<string, string>()
  const run = (program: string, args: string[], cwd?: string, commandEnv?: Readonly<Record<string, string | undefined>>): string => {
    if (program === 'herdr' && args.includes('agent') && args.includes('list')) return JSON.stringify({ result: { agents: [] } })
    if (program === 'herdr' && args.includes('agent') && args.includes('get')) {
      const name = args.at(-1)!
      return JSON.stringify({ result: { agent: { name, agent: chat.harness, cwd: folders.get(name) ?? cwd, interactive_ready: true, agent_status: 'idle' } } })
    }
    return fixture.run(program, args, cwd, commandEnv)
  }
  const install = async (name: string, folder: string) => {
    folders.set(name, folder)
    const answers = [name, folder, 'codex', '', '']
    const result = await init([], async () => answers.shift()!, fixture.home, run, fixture.pkg, '24.0.0', env)
    expect(result.code).toBe(0)
  }
  const acceptAsks = async (name: string, from: string[]) => {
    const listPath = join(env.XDG_STATE_HOME, 'positronic/machine/instances.json')
    const list = await readInstanceList(fixture.home, env)
    await repository('instanceList').write(listPath, {
      ...list,
      instances: list.instances.map(instance => instance.name === name ? { ...instance, asks: { from } } : instance),
    })
  }
  const stateRoot = join(env.XDG_STATE_HOME, 'positronic')
  const expectNoAskFiles = async (names: string[]) => {
    for (const name of names) {
      for (const folder of ['inbox', 'work/asks']) {
        await expect(readdir(join(stateRoot, name, folder))).rejects.toMatchObject({ code: 'ENOENT' })
      }
    }
  }
  let now = 0
  const clock = { now: () => now, sleep: async (ms: number) => { now += ms } }
  const chat = { harness: 'codex', draft: '', probes: [] as string[] }
  // Record prompt attempts separately from the checks that precede them.
  const herdr: string[][] = []
  const failures: string[] = []
  const record = (program: string, args: string[]): string => {
    if (program !== 'herdr') throw new Error(`unexpected command: ${program}`)
    if (args[3] === 'get' || args[3] === 'read') {
      chat.probes.push(args[3])
      return args[3] === 'get' ? run(program, args) : `› ${chat.draft || '\x1b[2mAsk anything\x1b[0m'}`
    }
    herdr.push(args)
    const failure = failures.shift()
    if (failure !== undefined) throw new Error(failure)
    return ''
  }
  const cli = async (args: string[]) => {
    const [verb, ...rest] = args as ['ask' | 'reply', ...string[]]
    const result = await askCommand(verb, rest, fixture.home, env, record, clock)
    if (result.code !== 0) throw Object.assign(new Error(result.stderr), result)
    return result
  }
  return { clock, chat, root: fixture.root, home: fixture.home, env, stateRoot, install, acceptAsks, expectNoAskFiles, cli, herdr, failures, close: fixture.close }
}

test('an unsupported chat leaves asks and replies saved without waiting or suggesting a retry', async () => {
  const fixture = await askFixture()
  const first = join(fixture.root, 'first instance')
  const second = join(fixture.root, 'second instance')
  try {
    await fixture.install('nova', first)
    await fixture.install('orbit', second)
    await fixture.acceptAsks('orbit', ['nova'])
    fixture.chat.harness = 'cursor'
    const saved = async (args: string[]) => {
      const failed = await fixture.cli(args).then(() => null, (error: { code: number; stderr: string }) => error)
      expect(failed).toMatchObject({ code: 1, stderr: expect.stringContaining('cannot be notified') })
      expect(failed!.stderr).toContain('saved')
      expect(failed!.stderr).not.toMatch(/retry|again|--id/i)
      return /^(?:ask|reply) (\S+)/.exec(failed!.stderr)![1]!
    }
    const id = await saved(['ask', '--folder', first, '--to', 'orbit', '--message', 'Which build?'])
    const log = join(fixture.stateRoot, 'nova/work/asks', `${id}.json`)
    expect(await repository('ask').read(log)).toMatchObject({ prompt: 'Which build?', status: 'open' })
    fixture.chat.harness = 'pi'
    await saved(['reply', '--folder', second, '--id', id, '--message', 'The second.'])
    const answer = join(fixture.stateRoot, 'nova/inbox', `${id}-answer.json`)
    expect(await repository('ask').read(answer)).toMatchObject({ status: 'answered', answer: 'The second.' })
    expect(fixture.clock.now()).toBe(0)
    expect(fixture.chat.probes).toEqual(['get', 'get'])
    expect(fixture.herdr).toEqual([])
  } finally {
    await fixture.close()
  }
}, 30000)

test('a draft defers a saved ask until a retry sees an idle chat and two empty looks', async () => {
  const fixture = await askFixture()
  const first = join(fixture.root, 'first instance')
  try {
    await fixture.install('nova', first)
    await fixture.install('orbit', join(fixture.root, 'second instance'))
    await fixture.acceptAsks('orbit', ['nova'])
    fixture.chat.draft = 'half a thought'
    const args = ['ask', '--folder', first, '--to', 'orbit', '--message', 'Which build passed?']
    const failed = await fixture.cli(args).then(() => null, (error: { code: number; stderr: string }) => error)
    expect(failed).toMatchObject({ code: 75, stderr: expect.stringContaining('draft') })
    expect(fixture.clock.now()).toBe(90_000)
    expect(fixture.herdr).toEqual([])
    const id = /--id (\S+)/.exec(failed!.stderr)![1]!
    const saved = await repository('ask').read(join(fixture.stateRoot, 'nova/work/asks', `${id}.json`))
    expect(saved).toMatchObject({ prompt: 'Which build passed?', status: 'open' })
    fixture.chat.draft = ''
    fixture.chat.probes.length = 0
    expect((await fixture.cli([...args, '--id', id])).stdout.trim()).toBe(id)
    expect(fixture.chat.probes).toEqual(['get', 'read', 'read', 'get'])
    expect(fixture.clock.now()).toBe(91_500)
    expect(fixture.herdr).toHaveLength(1)
  } finally {
    await fixture.close()
  }
}, 30000)

test('two instances ask and reply through the CLI without reading each other repositories', async () => {
  const fixture = await askFixture()
  const first = join(fixture.root, 'first instance')
  const second = join(fixture.root, 'second instance')

  try {
    await fixture.install('nova', first)
    await fixture.install('orbit', second)
    await fixture.acceptAsks('orbit', ['nova'])

    await chmod(second, 0o000)
    let id: string
    try {
      const sent = await fixture.cli(['ask', '--folder', first, '--to', 'orbit', '--message', 'Which build passed?'])
      id = sent.stdout.trim()
      expect(id).toMatch(/^[A-Za-z0-9_-]+$/)
    } finally {
      await chmod(second, 0o700)
    }
    expect(fixture.herdr).toEqual([['--session', 'orbit', 'agent', 'prompt', 'orbit',
      `ASK orbit [from nova nova; read only client scope nova and shared records; use positronic recall --ask-id ${id!}]: Which build passed? (ask ${id!}; answer with positronic reply --id ${id!})`]])

    await chmod(first, 0o000)
    try {
      await fixture.cli(['reply', '--folder', second, '--id', id!, '--message', 'The runtime check passed.'])
    } finally {
      await chmod(first, 0o700)
    }
    expect(fixture.herdr.at(-1)).toEqual(['--session', 'nova', 'agent', 'prompt', 'nova',
      `ANSWER nova [from orbit orbit]: The runtime check passed. (ask ${id!})`])

    const stateRoot = fixture.stateRoot
    await expect(repository('ask').read(join(stateRoot, 'orbit/inbox', `${id!}.json`))).resolves.toMatchObject({
      prompt: 'Which build passed?', status: 'answered', answer: 'The runtime check passed.',
    })
    await expect(repository('ask').read(join(stateRoot, 'nova/work/asks', `${id!}.json`))).resolves.toMatchObject({
      prompt: 'Which build passed?', status: 'open',
      between: {
        from: { instance: 'nova', session: 'nova' },
        to: { instance: 'orbit', session: 'orbit' },
        returnTo: { role: 'chat', instance: 'nova' },
        answeredBy: null,
      },
    })
    const files = { read: repository('ask').read, create: repository('ask').create, write: repository('ask').write, ensureDirectory: async () => undefined }
    await expect(readAsk('nova', id!, { stateRoot, files })).resolves.toMatchObject({
      prompt: 'Which build passed?', status: 'answered', answer: 'The runtime check passed.',
    })
    await expect(repository('ask').read(join(stateRoot, 'nova/inbox', `${id!}-answer.json`))).resolves.toMatchObject({
      answer: 'The runtime check passed.', status: 'answered',
    })
    await expect(repository('ask').read(join(stateRoot, 'orbit/work/asks', `${id!}-answer.json`))).resolves.toMatchObject({
      answer: 'The runtime check passed.', status: 'answered',
      between: { from: { instance: 'nova' }, to: { instance: 'orbit' }, answeredBy: { instance: 'orbit', session: 'orbit' } },
    })
  } finally {
    await chmod(first, 0o700).catch(() => undefined)
    await chmod(second, 0o700).catch(() => undefined)
    await fixture.close()
  }
}, 30000)

test('each permitted report kind reaches the labeled default route with its sender', async () => {
  const fixture = await askFixture()
  const first = join(fixture.root, 'first instance')
  const second = join(fixture.root, 'second instance')

  try {
    await fixture.install('nova', first)
    await fixture.install('orbit', second)
    await fixture.acceptAsks('orbit', ['nova'])

    for (const kind of ['needs-info', 'blocked', 'done'] as const) {
      const sent = await fixture.cli([
        'ask', '--folder', first, '--from', 'nova', '--to', 'orbit', '--kind', kind, '--message', `Report ${kind}`,
      ])
      const id = sent.stdout.trim()
      expect(fixture.herdr.at(-1)).toEqual([
        '--session', 'orbit', 'agent', 'prompt', 'orbit',
        `ASK orbit [from nova nova; read only client scope nova and shared records; use positronic recall --ask-id ${id}; kind ${kind}]: Report ${kind} (ask ${id}; answer with positronic reply --id ${id})`,
      ])
    }
  } finally {
    await fixture.close()
  }
}, 30000)

test('ask refuses an unsupported report kind before delivery', async () => {
  const fixture = await askFixture()
  const first = join(fixture.root, 'first instance')
  const second = join(fixture.root, 'second instance')

  try {
    await fixture.install('nova', first)
    await fixture.install('orbit', second)
    await fixture.acceptAsks('orbit', ['nova'])

    await expect(fixture.cli([
      'ask', '--folder', first, '--from', 'nova', '--to', 'orbit', '--kind', 'question', '--message', 'Report',
    ])).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('--kind must be one of needs-info, blocked, done') })
    expect(fixture.herdr).toEqual([])
    await fixture.expectNoAskFiles(['nova', 'orbit'])
  } finally {
    await fixture.close()
  }
}, 30000)

test('ask refuses a sender that does not match the registered instance', async () => {
  const fixture = await askFixture()
  const first = join(fixture.root, 'first instance')
  const second = join(fixture.root, 'second instance')

  try {
    await fixture.install('nova', first)
    await fixture.install('orbit', second)
    await fixture.acceptAsks('orbit', ['nova'])

    await expect(fixture.cli([
      'ask', '--folder', first, '--from', 'orbit', '--to', 'orbit', '--kind', 'done', '--message', 'Report',
    ])).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('--from orbit does not match this instance nova') })
    expect(fixture.herdr).toEqual([])
  } finally {
    await fixture.close()
  }
}, 30000)

test('ask refuses when the target does not accept the asker', async () => {
  const fixture = await askFixture()
  const first = join(fixture.root, 'first instance')
  const second = join(fixture.root, 'second instance')

  try {
    await fixture.install('nova', first)
    await fixture.install('orbit', second)
    await fixture.acceptAsks('orbit', [])

    await expect(fixture.cli(['ask', '--folder', first, '--to', 'orbit', '--message', 'Which build passed?']))
      .rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('ask refused by asks.from: nova may not ask orbit') })
    await fixture.expectNoAskFiles(['nova', 'orbit'])
    expect(fixture.herdr).toEqual([])
  } finally {
    await fixture.close()
  }
}, 30000)

test('ask refuses a folder whose config claims another registered instance', async () => {
  const fixture = await askFixture()
  const first = join(fixture.root, 'first instance')
  const second = join(fixture.root, 'second instance')
  const third = join(fixture.root, 'third instance')

  try {
    await fixture.install('nova', first)
    await fixture.install('orbit', second)
    await fixture.install('rogue', third)
    await fixture.acceptAsks('orbit', ['nova'])
    const configPath = join(third, 'positronic.config.json')
    const config = JSON.parse(await readFile(configPath, 'utf8')) as Record<string, unknown>
    await writeFile(configPath, `${JSON.stringify({ ...config, name: 'nova', session: 'nova' }, null, 2)}\n`)

    for (const verb of ['ask', 'reply'] as const) {
      const target = verb === 'ask' ? ['--to', 'orbit'] : ['--id', 'ask-1']
      await expect(askCommand(verb, ['--folder', third, ...target, '--message', 'Which build passed?'], fixture.home, fixture.env))
        .resolves.toMatchObject({
          code: 1,
          stderr: expect.stringContaining(`${verb} instance nova is registered at another folder`),
        })
    }

    await fixture.expectNoAskFiles(['nova', 'orbit', 'rogue'])
  } finally {
    await fixture.close()
  }
}, 30000)

test('an ask whose chat message fails is logged, and a retry with its id delivers it once', async () => {
  const fixture = await askFixture()
  const first = join(fixture.root, 'first instance')
  const second = join(fixture.root, 'second instance')

  try {
    await fixture.install('nova', first)
    await fixture.install('orbit', second)
    await fixture.acceptAsks('orbit', ['nova'])
    fixture.failures.push('herdr: session orbit did not answer')

    const failed = await fixture.cli(['ask', '--folder', first, '--to', 'orbit', '--message', 'Which build passed?'])
      .then(() => null, (error: { code: number; stderr: string }) => error)
    expect(failed).toMatchObject({ code: 1, stderr: expect.stringContaining('herdr: session orbit did not answer') })
    const id = /--id (\S+)/.exec(failed!.stderr)?.[1]
    expect(id).toMatch(/^[A-Za-z0-9_-]+$/)
    const logged = await repository('ask').read(join(fixture.stateRoot, 'nova/work/asks', `${id!}.json`))
    expect(logged).toMatchObject({ prompt: 'Which build passed?', status: 'open' })

    const retried = await fixture.cli(['ask', '--folder', first, '--to', 'orbit', '--id', id!, '--message', 'Which build passed?'])
    expect(retried.stdout.trim()).toBe(id)
    await expect(repository('ask').read(join(fixture.stateRoot, 'orbit/inbox', `${id!}.json`))).resolves.toEqual(logged)
    expect(fixture.herdr).toHaveLength(2)
    expect(fixture.herdr[1]).toEqual(fixture.herdr[0])
  } finally {
    await fixture.close()
  }
}, 30000)

const failedReport = async (fixture: Awaited<ReturnType<typeof askFixture>>, first: string, message: string) => {
  fixture.failures.push('herdr: session orbit did not answer')
  const failed = await fixture.cli([
    'ask', '--folder', first, '--to', 'orbit', '--kind', 'blocked', '--message', message,
  ]).then(() => null, (error: { code: number; stderr: string }) => error)
  expect(failed).toMatchObject({ code: 1, stderr: expect.stringContaining('herdr: session orbit did not answer') })
  const id = /--id (\S+)/.exec(failed!.stderr)?.[1]
  expect(id).toMatch(/^[A-Za-z0-9_-]+$/)
  return id!
}

test('a failed report retry cannot change its saved kind', async () => {
  const fixture = await askFixture()
  const first = join(fixture.root, 'first instance')
  const second = join(fixture.root, 'second instance')

  try {
    await fixture.install('nova', first)
    await fixture.install('orbit', second)
    await fixture.acceptAsks('orbit', ['nova'])
    const id = await failedReport(fixture, first, 'Need a decision')

    await expect(fixture.cli([
      'ask', '--folder', first, '--to', 'orbit', '--id', id, '--kind', 'done', '--message', 'Need a decision',
    ])).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('already holds another message') })
    expect(fixture.herdr).toHaveLength(1)
  } finally {
    await fixture.close()
  }
}, 30000)

test('a retry that omits the kind delivers the saved kind', async () => {
  const fixture = await askFixture()
  const first = join(fixture.root, 'first instance')
  const second = join(fixture.root, 'second instance')

  try {
    await fixture.install('nova', first)
    await fixture.install('orbit', second)
    await fixture.acceptAsks('orbit', ['nova'])
    const id = await failedReport(fixture, first, 'Need a decision')
    const saved = await repository('ask').read(join(fixture.stateRoot, 'nova/work/asks', `${id}.json`))

    // The original message, then the saved record's own text: both finish the same report.
    for (const message of ['Need a decision', saved!.prompt]) {
      const retried = await fixture.cli(['ask', '--folder', first, '--to', 'orbit', '--id', id, '--message', message])
      expect(retried.stdout.trim()).toBe(id)
      expect(fixture.herdr.at(-1)).toEqual([
        '--session', 'orbit', 'agent', 'prompt', 'orbit',
        `ASK orbit [from nova nova; read only client scope nova and shared records; use positronic recall --ask-id ${id}; kind blocked]: Need a decision (ask ${id}; answer with positronic reply --id ${id})`,
      ])
    }
    await expect(repository('ask').read(join(fixture.stateRoot, 'nova/work/asks', `${id}.json`))).resolves.toEqual(saved)
  } finally {
    await fixture.close()
  }
}, 30000)

test('message text reaches the chat as written, whatever replacement syntax it holds', async () => {
  const fixture = await askFixture()
  const first = join(fixture.root, 'first instance')
  const second = join(fixture.root, 'second instance')

  try {
    await fixture.install('nova', first)
    await fixture.install('orbit', second)
    await fixture.acceptAsks('orbit', ['nova'])

    for (const message of ['Report $&', "Report $' and $` and $1 and $$", 'Report {"kind":"x"} \\n']) {
      const sent = await fixture.cli(['ask', '--folder', first, '--to', 'orbit', '--kind', 'done', '--message', message])
      const id = sent.stdout.trim()
      expect(fixture.herdr.at(-1)).toEqual([
        '--session', 'orbit', 'agent', 'prompt', 'orbit',
        `ASK orbit [from nova nova; read only client scope nova and shared records; use positronic recall --ask-id ${id}; kind done]: ${message} (ask ${id}; answer with positronic reply --id ${id})`,
      ])
    }
  } finally {
    await fixture.close()
  }
}, 30000)

test('a reply to a report goes through the reply route as a plain answer', async () => {
  const fixture = await askFixture()
  const first = join(fixture.root, 'first instance')
  const second = join(fixture.root, 'second instance')

  try {
    await fixture.install('nova', first)
    await fixture.install('orbit', second)
    await fixture.acceptAsks('orbit', ['nova'])
    // No environment setting names another route; the stub throws if anything but herdr runs.
    Object.assign(fixture.env, { POSITRONIC_ASK_COMMAND: 'positronic-ask-receiver' })
    const sent = await fixture.cli(['ask', '--folder', first, '--to', 'orbit', '--kind', 'blocked', '--message', 'Need a decision'])
    const id = sent.stdout.trim()

    await fixture.cli(['reply', '--folder', second, '--id', id, '--message', 'Use the second build.'])
    expect(fixture.herdr.at(-1)).toEqual([
      '--session', 'nova', 'agent', 'prompt', 'nova', `ANSWER nova [from orbit orbit]: Use the second build. (ask ${id})`,
    ])
    await expect(repository('ask').read(join(fixture.stateRoot, 'orbit/inbox', `${id}.json`)))
      .resolves.toMatchObject({ status: 'answered', answer: 'Use the second build.' })
  } finally {
    await fixture.close()
  }
}, 30000)

test('a plain question in the saved form of a report is refused, never rewritten', async () => {
  const fixture = await askFixture()
  const first = join(fixture.root, 'first instance')
  const second = join(fixture.root, 'second instance')

  try {
    await fixture.install('nova', first)
    await fixture.install('orbit', second)
    await fixture.acceptAsks('orbit', ['nova'])
    const shaped = JSON.stringify({ kind: 'done', message: 'Shipped' })

    for (const retry of [[], ['--id', 'never-saved']]) {
      await expect(fixture.cli(['ask', '--folder', first, '--to', 'orbit', ...retry, '--message', shaped]))
        .rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('pass its text with --kind') })
    }
    expect(fixture.herdr).toEqual([])
    await fixture.expectNoAskFiles(['nova', 'orbit'])

    // With a kind of its own, the same text is only the message.
    const sent = await fixture.cli(['ask', '--folder', first, '--to', 'orbit', '--kind', 'blocked', '--message', shaped])
    expect(fixture.herdr.at(-1)?.at(-1)).toContain(`; kind blocked]: ${shaped} (ask ${sent.stdout.trim()};`)
  } finally {
    await fixture.close()
  }
}, 30000)

test('a note refuses a report kind rather than dropping it', async () => {
  const fixture = await askFixture()
  const first = join(fixture.root, 'first instance')
  const second = join(fixture.root, 'second instance')

  try {
    await fixture.install('nova', first)
    await fixture.install('orbit', second)
    await fixture.acceptAsks('orbit', ['nova'])

    await expect(fixture.cli([
      'ask', '--folder', first, '--to', 'orbit', '--note', '--kind', 'blocked', '--message', 'Need a decision',
    ])).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('--note does not take --kind') })
    expect(fixture.herdr).toEqual([])
    await expect(readdir(join(fixture.stateRoot, 'orbit/inbox'))).rejects.toMatchObject({ code: 'ENOENT' })
  } finally {
    await fixture.close()
  }
}, 30000)
