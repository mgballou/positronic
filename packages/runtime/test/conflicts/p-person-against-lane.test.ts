/**
 * Conflict row P: the person against a lane or a handoff. The chat inbox holds
 * machine messages while the person types and releases them when the turn
 * ends (proposal 007, row P).
 */

import { describe, expect, it } from 'vitest'

import { chatAddress, emptyChatInbox, endChatTurn, enqueueChatMessage } from '../../src/index.js'

const message = (body: string) => ({ target: chatAddress('nova'), body })

describe('P: the chat inbox holds machine messages while the person types', () => {
  it('delivers nothing to an open turn and keeps the message', () => {
    const out = enqueueChatMessage(emptyChatInbox(), message('run finished'), true)

    expect(out.delivered).toEqual([])
    expect(out.inbox.pending).toEqual([message('run finished')])
  })

  it('keeps messages in order across a turn and releases them when it ends', () => {
    let inbox = emptyChatInbox()
    for (const body of ['one', 'two']) inbox = enqueueChatMessage(inbox, message(body), true).inbox

    const out = endChatTurn(inbox)

    expect(out.delivered.map((m) => m.body)).toEqual(['one', 'two'])
    expect(out.inbox.pending).toEqual([])
  })

  it('delivers queued messages with a new one once the turn is closed', () => {
    const held = enqueueChatMessage(emptyChatInbox(), message('one'), true).inbox

    const out = enqueueChatMessage(held, message('two'), false)

    expect(out.delivered.map((m) => m.body)).toEqual(['one', 'two'])
    expect(out.inbox.pending).toEqual([])
  })

  it('addresses the message to this instance chat role', () => {
    expect(chatAddress('nova')).toEqual({ role: 'chat', instance: 'nova' })
  })
})
