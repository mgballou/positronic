import { describe, expect, it } from 'vitest'
import {
  chatAddress,
  emptyChatInbox,
  endChatTurn,
  enqueueChatMessage,
  type ChatInboxMessage,
} from '@positronic/runtime'
import { HARNESSES } from '../src/install-config.js'

class FakeChatHarness {
  private inbox = emptyChatInbox()
  readonly visible: ChatInboxMessage[] = []

  send(message: ChatInboxMessage, personTurnOpen: boolean): void {
    const result = enqueueChatMessage(this.inbox, message, personTurnOpen)
    this.inbox = result.inbox
    this.visible.push(...result.delivered)
  }

  endTurn(): void {
    const result = endChatTurn(this.inbox)
    this.inbox = result.inbox
    this.visible.push(...result.delivered)
  }
}

describe.each(HARNESSES)('%s chat inbox', (harness) => {
  it('releases an empty inbox without delivering a message', () => {
    const fake = new FakeChatHarness()

    fake.endTurn()
    fake.endTurn()

    expect(fake.visible).toEqual([])
  })

  it('delivers queued messages before a message arriving after the turn closes', () => {
    const fake = new FakeChatHarness()
    const address = chatAddress(`instance-${harness}`)
    fake.send({ target: address, body: 'during turn' }, true)
    fake.send({ target: address, body: 'after turn' }, false)

    expect(fake.visible.map((message) => message.body)).toEqual(['during turn', 'after turn'])
    fake.endTurn()
    expect(fake.visible.map((message) => message.body)).toEqual(['during turn', 'after turn'])
  })

  it('holds messages during a turn and releases them once, in order', () => {
    const fake = new FakeChatHarness()
    const address = chatAddress(`instance-${harness}`)
    fake.send({ target: address, body: 'first' }, true)
    fake.send({ target: address, body: 'second' }, true)

    expect(fake.visible).toEqual([])
    fake.endTurn()
    expect(fake.visible.map((message) => message.body)).toEqual(['first', 'second'])
    fake.endTurn()
    expect(fake.visible.map((message) => message.body)).toEqual(['first', 'second'])
    expect(fake.visible[0]?.target).toEqual({ role: 'chat', instance: `instance-${harness}` })
  })
})
