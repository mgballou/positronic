import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'

import type { Ask, InstanceList, MachineInstance } from '@positronic/records'
import { beforeEach, describe, expect, it } from 'vitest'

import { repository } from '../src/repository.js'
import { useRoot } from './helpers.js'
import { instance } from './fixtures/ask/instances.js'
import { AskRefused, AskUndelivered, answerAsk, readAsk, sendAsk, type AskAuthorizer, type AskFilePort } from '../src/ask.js'

const box = useRoot()
const one = (): MachineInstance => instance('first', join(box.root, 'repos/first'))
const two = (): MachineInstance => instance('second', join(box.root, 'repos/second'), 'second-session', ['first'])
const stateRoot = (): string => join(box.root, 'state/positronic')
const inbox = (name: string, id: string): string => join(stateRoot(), name, 'inbox', `${id}.json`)
const listPath = (): string => join(stateRoot(), 'machine/instances.json')
const instanceState = (name: string): string => join(stateRoot(), name)

const acceptsFrom: AskAuthorizer = (sender, target) =>
  target.asks.from.includes(sender.name) ? null : `${target.name} does not take asks from ${sender.name}`

/** What reached each chat role, as herdr would deliver it. */
const chat: { session: string; role: string; line: string }[] = []
beforeEach(() => { chat.length = 0 })

const inside = (path: string, root: string): boolean => path === root || path.startsWith(`${root}/`)

const setup = async (instances: readonly MachineInstance[]): Promise<void> => {
  await mkdir(join(stateRoot(), 'machine'), { recursive: true })
  await repository('instanceList').write(listPath(), { instances: [...instances] })
}

const files = (own: string, peerInbox: string): AskFilePort => {
  const assertAllowed = (path: string): void => {
    if (!inside(path, own) && !inside(path, peerInbox)) throw new Error(`out-of-scope path: ${path}`)
  }
  return {
    async read(path) {
      assertAllowed(path)
      return await repository('ask').read(path)
    },
    async create(path, record) {
      assertAllowed(path)
      return await repository('ask').create(path, record)
    },
    async write(path, record) {
      assertAllowed(path)
      await repository('ask').write(path, record)
    },
    async ensureDirectory(path) {
      assertAllowed(path)
      await mkdir(path, { recursive: true })
    },
  }
}

const dependencies = (all: readonly MachineInstance[], own: string, peerInbox: string, port = files(own, peerInbox)) => ({
  stateRoot: stateRoot(),
  readInstanceList: async (): Promise<InstanceList> => await repository('instanceList').read(listPath()) ?? { instances: [...all] },
  files: port,
  send: async (to: MachineInstance, line: string) => { chat.push({ session: to.session, role: to.chatRole, line }) },
  now: () => '2026-10-15T12:00:00.000Z',
  id: () => 'ask-1',
})

describe('instance asks', () => {
  it('delivers an ask and its answer through the instance inboxes', async () => {
    const asker = one()
    const target = two()
    await setup([asker, target])

    const sent = await sendAsk(
      asker,
      target.name,
      'Which build passed?',
      dependencies([asker, target], instanceState(asker.name), join(stateRoot(), target.name, 'inbox')),
      acceptsFrom,
    )
    expect(await repository('ask').read(inbox(target.name, sent.id))).toMatchObject({
      id: 'ask-1',
      prompt: 'Which build passed?',
      status: 'open',
    })
    expect(chat).toEqual([{
      session: 'second-session',
      role: 'second',
      line: 'ASK second [from first first; read only client scope first and shared records; use positronic recall --ask-id ask-1]: Which build passed? (ask ask-1; answer with positronic reply --id ask-1)',
    }])

    const answered = await answerAsk(
      target,
      sent.id,
      'The runtime check passed.',
      dependencies([asker, target], instanceState(target.name), join(stateRoot(), asker.name, 'inbox')),
    )
    expect(await repository('ask').read(inbox(asker.name, `${sent.id}-answer`))).toMatchObject({
      id: sent.id,
      answer: 'The runtime check passed.',
      status: 'answered',
    })
    expect(answered.answer).toBe('The runtime check passed.')
    const completed = { id: 'ask-1', status: 'answered', answer: 'The runtime check passed.', answeredAt: '2026-10-15T12:00:00.000Z' }
    await expect(repository('ask').read(inbox(target.name, sent.id))).resolves.toMatchObject(completed)
    await expect(readAsk(target.name, sent.id, { stateRoot: stateRoot(), files: files(instanceState(target.name), '') }))
      .resolves.toMatchObject(completed)
    await expect(readAsk(asker.name, sent.id, { stateRoot: stateRoot(), files: files(instanceState(asker.name), '') }))
      .resolves.toMatchObject(completed)
    expect(chat.at(-1)).toEqual({
      session: 'first-session',
      role: 'first',
      line: 'ANSWER first [from second second]: The runtime check passed. (ask ask-1)',
    })
  })

  it('refuses an unknown target and includes its name', async () => {
    const asker = one()
    await setup([asker])

    await expect(sendAsk(
      asker,
      'missing-instance',
      'Question?',
      dependencies([asker], instanceState(asker.name), join(stateRoot(), 'missing-instance', 'inbox')),
      acceptsFrom,
    ))
      .rejects.toThrow('missing-instance')
  })
})

describe('ask authorization', () => {
  it('refuses an ask the target does not take without writing either record', async () => {
    const asker = one()
    const target = { ...two(), asks: { from: [] } }
    await setup([asker, target])

    await expect(sendAsk(
      asker,
      target.name,
      'Question?',
      dependencies([asker, target], instanceState(asker.name), join(stateRoot(), target.name, 'inbox')),
      acceptsFrom,
    )).rejects.toEqual(new AskRefused('second does not take asks from first'))

    await expect(repository('ask').read(join(instanceState(asker.name), 'work', 'asks', 'ask-1.json'))).resolves.toBeNull()
    await expect(repository('ask').read(inbox(target.name, 'ask-1'))).resolves.toBeNull()
    expect(chat).toEqual([])
  })

  it('authorizes the sender and target entries it delivers to and writes nothing on refusal', async () => {
    const asker = one()
    const target = two()
    await setup([asker, target])
    const seen: string[] = []

    await expect(sendAsk(
      asker,
      target.name,
      'Question?',
      dependencies([asker, target], instanceState(asker.name), join(stateRoot(), target.name, 'inbox')),
      (sender, to) => {
        seen.push(`${sender.folder} -> ${to.folder}`)
        return 'refused for the test'
      },
    )).rejects.toEqual(new AskRefused('refused for the test'))

    expect(seen).toEqual([`${asker.folder} -> ${target.folder}`])
    await expect(repository('ask').read(inbox(target.name, 'ask-1'))).resolves.toBeNull()
    await expect(repository('ask').read(join(instanceState(asker.name), 'work', 'asks', 'ask-1.json'))).resolves.toBeNull()
  })

  it('refuses a sender whose registered folder differs from the one it claims', async () => {
    const asker = one()
    const target = two()
    await setup([{ ...asker, folder: join(box.root, 'repos/elsewhere') }, target])

    await expect(sendAsk(
      asker,
      target.name,
      'Question?',
      dependencies([asker, target], instanceState(asker.name), join(stateRoot(), target.name, 'inbox')),
      acceptsFrom,
    )).rejects.toThrow('unregistered ask sender: first')
  })
})

/** A port whose first create at `path` fails, as a full disk or a killed process would. */
const failingOnce = (port: AskFilePort, path: string): AskFilePort => {
  let failed = false
  return {
    ...port,
    async create(file, record) {
      if (file === path && !failed) {
        failed = true
        throw new Error(`injected failure at ${file}`)
      }
      return await port.create(file, record)
    },
  }
}

describe('ask parties', () => {
  it('logs both parties and the return address on each side, and who answered', async () => {
    const asker = one()
    const target = two()
    await setup([asker, target])
    await sendAsk(asker, target.name, 'Question?', dependencies(
      [asker, target], instanceState(asker.name), join(stateRoot(), target.name, 'inbox'),
    ), acceptsFrom)
    const between = {
      from: { instance: 'first', session: 'first-session' },
      to: { instance: 'second', session: 'second-session' },
      returnTo: { role: 'chat', instance: 'first' },
      answeredBy: null,
    }
    for (const path of [join(instanceState(asker.name), 'work', 'asks', 'ask-1.json'), inbox(target.name, 'ask-1')]) {
      await expect(repository('ask').read(path)).resolves.toMatchObject({ between })
    }

    await answerAsk(target, 'ask-1', 'Answer.', dependencies(
      [asker, target], instanceState(target.name), join(stateRoot(), asker.name, 'inbox'),
    ))
    const answeredBy = { instance: 'second', session: 'second-session' }
    for (const path of [
      join(instanceState(target.name), 'work', 'asks', 'ask-1-answer.json'),
      inbox(target.name, 'ask-1'),
      inbox(asker.name, 'ask-1-answer'),
    ]) {
      await expect(repository('ask').read(path)).resolves.toMatchObject({ between: { ...between, answeredBy } })
    }
  })

  it('routes the answer to the return address after the asker restarts in a new session', async () => {
    const asker = one()
    const target = two()
    await setup([asker, target])
    await sendAsk(asker, target.name, 'Question?', dependencies(
      [asker, target], instanceState(asker.name), join(stateRoot(), target.name, 'inbox'),
    ), acceptsFrom)
    const restarted = { ...asker, session: 'first-session-2' }
    await setup([restarted, target])

    await answerAsk(target, 'ask-1', 'Answer.', dependencies(
      [restarted, target], instanceState(target.name), join(stateRoot(), asker.name, 'inbox'),
    ))
    expect(chat.at(-1)).toMatchObject({ session: 'first-session-2', role: 'first' })
  })
})

describe('ask completion', () => {
  it('reads an asker log as open until the answer arrives', async () => {
    const asker = one()
    const target = two()
    await setup([asker, target])
    const sent = await sendAsk(asker, target.name, 'Question?', dependencies(
      [asker, target], instanceState(asker.name), join(stateRoot(), target.name, 'inbox'),
    ), acceptsFrom)

    await expect(readAsk(asker.name, sent.id, { stateRoot: stateRoot(), files: files(instanceState(asker.name), '') }))
      .resolves.toMatchObject({ status: 'open', answer: null })
  })

  it('refuses a second, different answer and finishes a repeated one without a second copy', async () => {
    const asker = one()
    const target = two()
    await setup([asker, target])
    await sendAsk(asker, target.name, 'Question?', dependencies(
      [asker, target], instanceState(asker.name), join(stateRoot(), target.name, 'inbox'),
    ), acceptsFrom)
    const deps = dependencies([asker, target], instanceState(target.name), join(stateRoot(), asker.name, 'inbox'))
    const first = await answerAsk(target, 'ask-1', 'Answer.', deps)

    await expect(answerAsk(target, 'ask-1', 'Another answer.', deps)).rejects.toThrow('ask ask-1 is already answered')
    await expect(answerAsk(target, 'ask-1', 'Answer.', { ...deps, now: () => '2026-10-15T12:05:00.000Z' }))
      .resolves.toEqual(first)
    await expect(repository('ask').read(inbox(target.name, 'ask-1'))).resolves.toEqual(first)
    await expect(repository('ask').read(inbox(asker.name, 'ask-1-answer'))).resolves.toEqual(first)
  })
})

describe('ask recovery', () => {
  it('fails loudly when the chat message cannot be delivered', async () => {
    const asker = one()
    const target = two()
    await setup([asker, target])
    const deps = {
      ...dependencies([asker, target], instanceState(asker.name), join(stateRoot(), target.name, 'inbox')),
      send: async () => { throw new Error('herdr: no session second-session') },
    }

    await expect(sendAsk(asker, target.name, 'Question?', deps, acceptsFrom)).rejects.toThrow('herdr: no session second-session')
  })

  it('keeps the sender log when the peer inbox write fails, and a retry with the same id delivers once', async () => {
    const asker = one()
    const target = two()
    await setup([asker, target])
    const own = instanceState(asker.name)
    const peer = join(stateRoot(), target.name, 'inbox')
    const deps = dependencies([asker, target], own, peer, failingOnce(files(own, peer), inbox(target.name, 'ask-1')))

    await expect(sendAsk(asker, target.name, 'Question?', deps, acceptsFrom)).rejects.toBeInstanceOf(AskUndelivered)
    const logged = await repository('ask').read(join(own, 'work', 'asks', 'ask-1.json'))
    expect(logged).toMatchObject({ id: 'ask-1', prompt: 'Question?', status: 'open' })
    await expect(repository('ask').read(inbox(target.name, 'ask-1'))).resolves.toBeNull()
    expect(chat).toEqual([])

    await sendAsk(asker, target.name, 'Question?', { ...deps, now: () => '2026-10-15T12:05:00.000Z' }, acceptsFrom)
    await expect(repository('ask').read(inbox(target.name, 'ask-1'))).resolves.toEqual(logged)
    await expect(repository('ask').read(join(own, 'work', 'asks', 'ask-1.json'))).resolves.toEqual(logged)
    expect(chat).toHaveLength(1)
  })

  it('refuses to reuse an ask id for another question', async () => {
    const asker = one()
    const target = two()
    await setup([asker, target])
    const deps = dependencies([asker, target], instanceState(asker.name), join(stateRoot(), target.name, 'inbox'))

    await sendAsk(asker, target.name, 'Question?', deps, acceptsFrom)
    await expect(sendAsk(asker, target.name, 'Another question?', deps, acceptsFrom))
      .rejects.toThrow('ask ask-1 already holds another message')
    expect(chat).toHaveLength(1)
  })

  it('keeps the responder log when the asker inbox write fails, and a retry delivers the same answer once', async () => {
    const asker = one()
    const target = two()
    await setup([asker, target])
    await sendAsk(asker, target.name, 'Question?', dependencies(
      [asker, target], instanceState(asker.name), join(stateRoot(), target.name, 'inbox'),
    ), acceptsFrom)
    const own = instanceState(target.name)
    const peer = join(stateRoot(), asker.name, 'inbox')
    const deps = dependencies([asker, target], own, peer, failingOnce(files(own, peer), inbox(asker.name, 'ask-1-answer')))

    await expect(answerAsk(target, 'ask-1', 'Answer.', deps)).rejects.toBeInstanceOf(AskUndelivered)
    const logged = await repository('ask').read(join(own, 'work', 'asks', 'ask-1-answer.json'))
    expect(logged).toMatchObject({ id: 'ask-1', answer: 'Answer.', status: 'answered' })
    await expect(repository('ask').read(inbox(asker.name, 'ask-1-answer'))).resolves.toBeNull()
    expect(chat).toHaveLength(1)

    await answerAsk(target, 'ask-1', 'Answer.', { ...deps, now: () => '2026-10-15T12:05:00.000Z' })
    await expect(repository('ask').read(inbox(asker.name, 'ask-1-answer'))).resolves.toEqual(logged)
    expect(chat).toHaveLength(2)
    expect(chat[1]!.line).toContain('ANSWER first')
  })
})

describe('ask filesystem scope', () => {
  it('never reads either instance repository while sending or answering', async () => {
    const asker = one()
    const target = two()
    await setup([asker, target])
    const sendDeps = dependencies(
      [asker, target],
      instanceState(asker.name),
      join(stateRoot(), target.name, 'inbox'),
    )

    const sent = await sendAsk(asker, target.name, 'Question?', sendDeps, acceptsFrom)
    const answerDeps = dependencies(
      [asker, target],
      instanceState(target.name),
      join(stateRoot(), asker.name, 'inbox'),
    )
    await answerAsk(target, sent.id, 'Answer.', answerDeps)
  })

  it('does not expose a message until its atomic create completes', async () => {
    const asker = one()
    const target = two()
    await setup([asker, target])
    const path = inbox(target.name, 'ask-1')
    let release!: () => void
    let entered!: () => void
    const creating = new Promise<void>((resolve) => { entered = resolve })
    const unblocked = files(instanceState(asker.name), join(stateRoot(), target.name, 'inbox'))
    const blockedPort: AskFilePort = {
      ...unblocked,
      async create(file, record: Ask) {
        if (file !== path) return await unblocked.create(file, record)
        entered()
        await new Promise<void>((resolve) => { release = resolve })
        return await unblocked.create(file, record)
      },
    }

    const sending = sendAsk(
      asker,
      target.name,
      'A complete message.',
      dependencies(
        [asker, target],
        instanceState(asker.name),
        join(stateRoot(), target.name, 'inbox'),
        blockedPort,
      ),
      acceptsFrom,
    )
    await creating
    await expect(repository('ask').read(path)).resolves.toBeNull()
    release()
    await sending
    await expect(repository('ask').read(path)).resolves.toMatchObject({ prompt: 'A complete message.' })
  })
})
