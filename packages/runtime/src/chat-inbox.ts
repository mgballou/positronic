import type { ReportBackAddress } from '@positronic/records'

export type ChatInboxMessage = {
  readonly target: ReportBackAddress
  readonly body: string
}

export type ChatInbox = {
  readonly pending: readonly ChatInboxMessage[]
}

export type ChatInboxDelivery = {
  readonly inbox: ChatInbox
  readonly delivered: readonly ChatInboxMessage[]
}

export const emptyChatInbox = (): ChatInbox => ({ pending: [] })

/** Build the existing role-plus-instance address for this instance's chat. */
export const chatAddress = (instance: string): ReportBackAddress => ({ role: 'chat', instance })

/** Queue while the person is typing; otherwise release queued and new messages. */
export const enqueueChatMessage = (
  inbox: ChatInbox,
  message: ChatInboxMessage,
  personTurnOpen: boolean,
): ChatInboxDelivery => personTurnOpen
  ? { inbox: { pending: [...inbox.pending, message] }, delivered: [] }
  : { inbox: emptyChatInbox(), delivered: [...inbox.pending, message] }

/** Release queued messages once the harness signals the person's turn ended. */
export const endChatTurn = (inbox: ChatInbox): ChatInboxDelivery => ({
  inbox: emptyChatInbox(),
  delivered: inbox.pending,
})
