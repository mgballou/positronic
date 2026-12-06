import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import type { Ask, InstanceList, MachineInstance } from '@positronic/records'

import { chatAddress } from './chat-inbox.js'

/** The only record operations ask delivery needs. Implement with repository('ask'). */
export interface AskFilePort {
  read(path: string): Promise<Ask | null>
  create(path: string, ask: Ask): Promise<boolean>
  /** Replace the record atomically; used only to complete the target's own inbox record. */
  write(path: string, ask: Ask): Promise<void>
  ensureDirectory(path: string): Promise<void>
}

/** Sends one line to an instance's chat role (ADR 0017). Rejects when the line was not delivered. */
export type AskMessenger = (to: MachineInstance, line: string) => Promise<void>

/** Capabilities needed by an ask or answer. The list reader is the CLI's existing reader. */
export interface AskDependencies {
  /** `$XDG_STATE_HOME/positronic`, shared by the machine's registered instances. */
  readonly stateRoot: string
  readonly readInstanceList: () => Promise<InstanceList>
  readonly files: AskFilePort
  readonly send: AskMessenger
  readonly now?: () => string
  readonly id?: () => string
}

/**
 * Decides whether a sender may ask a target, both as resolved from the list read used for delivery.
 * Returns the refusal, or `null` to allow.
 */
export type AskAuthorizer = (sender: MachineInstance, target: MachineInstance) => string | null

/** The target refused the ask; nothing was written. */
export class AskRefused extends Error {
  override readonly name = 'AskRefused'
}

/**
 * The ask or answer is logged on this side, but a later step failed. Running the same command
 * again with the same id finishes it without writing or sending a second copy.
 */
export class AskUndelivered extends Error {
  override readonly name = 'AskUndelivered'

  constructor(readonly id: string, cause: unknown) {
    super(`ask ${id} is logged but not delivered: ${cause instanceof Error ? cause.message : String(cause)}`, { cause })
  }
}
const inboxPath = (stateRoot: string, instance: string, id: string): string =>
  join(stateRoot, instance, 'inbox', `${id}.json`)

const logPath = (stateRoot: string, instance: string, id: string): string =>
  join(stateRoot, instance, 'work', 'asks', `${id}.json`)

const timestamp = (deps: AskDependencies): string => (deps.now ?? (() => new Date().toISOString()))()
const messageId = (deps: AskDependencies): string => (deps.id ?? randomUUID)()

const createRecord = async (deps: AskDependencies, path: string, record: Ask): Promise<void> => {
  await deps.files.ensureDirectory(dirname(path))
  if (await deps.files.create(path, record)) return
  // The same record is already there when a retry finishes an earlier, interrupted run.
  if (!isDeepStrictEqual(await deps.files.read(path), record)) throw new Error(`ask message already exists: ${path}`)
}

/** Run the steps after this side's log is written; a failure there leaves an ask a retry can finish. */
const deliver = async (id: string, steps: () => Promise<void>): Promise<void> => {
  try {
    await steps()
  } catch (error) {
    throw new AskUndelivered(id, error)
  }
}

const byName = (list: InstanceList, name: string): MachineInstance | undefined =>
  list.instances.find((instance) => instance.name === name)

const byIdentity = (list: InstanceList, instance: MachineInstance): MachineInstance | undefined =>
  list.instances.find((entry) =>
    entry.name === instance.name && entry.session === instance.session && entry.folder === instance.folder)

// The asker's instance name is its client tag in the client network. Carry the read scope in the
// message the target actually receives; otherwise a plain question can invite an unscoped lookup.
const askLine = (to: MachineInstance, sender: MachineInstance, ask: Ask): string =>
  `ASK ${to.name} [from ${sender.name} ${sender.chatRole}; read only client scope ${sender.name} and shared records; use positronic recall --ask-id ${ask.id}]: ${ask.prompt} (ask ${ask.id}; answer with positronic reply --id ${ask.id})`

const answerLine = (asker: MachineInstance, recipient: MachineInstance, answered: Ask): string =>
  `ANSWER ${asker.name} [from ${recipient.name} ${recipient.chatRole}]: ${answered.answer ?? ''} (ask ${answered.id})`

const party = (instance: MachineInstance): { instance: string; session: string } =>
  ({ instance: instance.name, session: instance.session })

const safeId = (id: string): string => {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id)) throw new Error(`invalid ask id: ${id}`)
  return id
}

/**
 * Resolve a target from the machine list, authorize the entries that delivery uses, deliver one
 * atomic inbox record, and message the target's chat role.
 */
export const sendAsk = async (
  from: MachineInstance,
  toName: string,
  question: string,
  deps: AskDependencies,
  authorize: AskAuthorizer,
): Promise<Ask> => {
  const list = await deps.readInstanceList()
  const sender = byIdentity(list, from)
  if (sender === undefined) throw new Error(`unregistered ask sender: ${from.name}`)
  const to = byName(list, toName)
  if (to === undefined) throw new Error(`unknown ask target: ${toName}`)
  // A retry passes the id of an ask it logged before, and finishes that ask rather than a new one.
  const id = safeId(messageId(deps))
  const ownLog = logPath(deps.stateRoot, sender.name, id)
  const prior = await deps.files.read(ownLog)
  if (prior !== null && (prior.prompt !== question || prior.between?.to.instance !== to.name)) {
    throw new Error(`ask ${id} already holds another message`)
  }
  const ask: Ask = prior ?? {
    id,
    promptId: id,
    prompt: question,
    askedAt: timestamp(deps),
    askedBy: { kind: 'agent', session: sender.session },
    status: 'open',
    answer: null,
    answeredAt: null,
    between: { from: party(sender), to: party(to), returnTo: chatAddress(sender.name), answeredBy: null },
  }

  const refusal = authorize(sender, to)
  if (refusal !== null) {
    throw new AskRefused(refusal)
  }
  if (ask.status !== 'open') throw new Error(`ask ${id} is ${ask.status}`)

  // The sender's log comes first, so a failure after it leaves an ask the sender can see and retry.
  await createRecord(deps, ownLog, ask)
  await deliver(id, async () => {
    await createRecord(deps, inboxPath(deps.stateRoot, to.name, id), ask)
    await deps.send(to, askLine(to, sender, ask))
  })
  return ask
}

/** Answer an open inbox ask, delivering the answer back to its registered sender's chat role. */
export const answerAsk = async (
  from: MachineInstance,
  askId: string,
  answer: string,
  deps: AskDependencies,
): Promise<Ask> => {
  const list = await deps.readInstanceList()
  const recipient = byIdentity(list, from)
  if (recipient === undefined) throw new Error(`unregistered ask recipient: ${from.name}`)
  const id = safeId(askId)
  const incomingPath = inboxPath(deps.stateRoot, recipient.name, id)
  const incoming = await deps.files.read(incomingPath)
  if (incoming === null) throw new Error(`ask not found in ${recipient.name} inbox: ${askId}`)
  if (incoming.between === undefined) throw new Error(`ask has no return address: ${askId}`)
  const between = incoming.between

  // The return address names the asker's instance, so a restart into a new session still gets the answer.
  const asker = byName(list, between.returnTo.instance)
  if (asker === undefined) throw new Error(`ask sender is not registered: ${between.returnTo.instance}`)

  // The target's inbox record is the ask's authoritative state: a reply completes it first, so a
  // retry with the same answer finishes the earlier run and another answer is refused.
  let answered: Ask
  if (incoming.status === 'answered') {
    if (incoming.answer !== answer) throw new Error(`ask ${id} is already answered`)
    answered = incoming
  } else if (incoming.status === 'open') {
    answered = {
      ...incoming,
      status: 'answered',
      answer,
      answeredAt: timestamp(deps),
      between: { ...between, answeredBy: party(recipient) },
    }
    await deps.files.write(incomingPath, answered)
  } else {
    throw new Error(`ask is not open: ${askId}`)
  }

  await deliver(id, async () => {
    await createRecord(deps, logPath(deps.stateRoot, recipient.name, `${id}-answer`), answered)
    await createRecord(deps, inboxPath(deps.stateRoot, asker.name, `${id}-answer`), answered)
    await deps.send(asker, answerLine(asker, recipient, answered))
  })
  return answered
}

/**
 * One ask's state as an instance sees it. The target's inbox record is completed by its reply; the
 * asker's log stays as sent, and the answer delivered to its inbox completes it.
 */
export const readAsk = async (
  instance: string,
  askId: string,
  deps: Pick<AskDependencies, 'stateRoot' | 'files'>,
): Promise<Ask | null> => {
  const id = safeId(askId)
  const sent = await deps.files.read(logPath(deps.stateRoot, instance, id))
  if (sent === null) return await deps.files.read(inboxPath(deps.stateRoot, instance, id))
  if (sent.status !== 'open') return sent
  const answer = await deps.files.read(inboxPath(deps.stateRoot, instance, `${id}-answer`))
  return answer?.status === 'answered' ? answer : sent
}
