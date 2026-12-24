/**
 * `positronic contact`: one message from an agent to an instance's chat.
 *
 * The message is saved first. Nothing is typed until the chat is idle and its
 * input box is empty on two looks in a row, and then only the line that names
 * the sender and the saved file.
 */

import { createHash } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { parseArgs } from 'node:util'

import { createFile, herdrSession, runHerdr } from '@positronic/runtime'

import {
  ASK_KINDS, chatDraft, contactLine, contactNote, isAskKind, isAskSender, readsChatBox, sessionFromSocket,
} from '../../../packages/deciding/src/ask-route.js'
import type { Contact } from '../../../packages/deciding/src/ask-route.js'
import { namesFor } from '../../../packages/deciding/src/names.js'
import { command } from './command.js'
import type { Command } from './command.js'
import type { Env, Result } from './control.js'
import { readConfig } from './install-config.js'

const usage = `usage: positronic contact --folder <instance folder> --kind ${ASK_KINDS.join('|')} --from <your pane id> --text=<message> [--wait <seconds>]\nDelivery needs more than 1.5 seconds. Use --wait 0 to save without checking the chat.\n`

/** Under the two minutes an agent's shell tool commonly allows. */
const DEFAULT_WAIT_SECONDS = 90
/** Saved, but the chat was not free to take it; the same command finishes it (EX_TEMPFAIL). */
export const CONTACT_DEFERRED = 75
const LOOK_AGAIN_MS = 1_500
const RETRY_MS = 5_000

export type ContactDeps = {
  readonly env: Env
  readonly run: Command
  readonly sleep: (ms: number) => Promise<void>
  readonly now: () => number
}

export type ChatClock = Pick<ContactDeps, 'sleep' | 'now'>
export const liveClock: ChatClock = { sleep: ms => setTimeout(ms), now: Date.now }
const live: ContactDeps = { env: process.env, run: command, ...liveClock }

export class ChatDeferred extends Error {}
export class UnsupportedChat extends Error {}

type ChatTarget = { session: string; chatRole: string; harness?: string }
type Agent = { agent_status?: string; agent?: string }

const busy = (agent: Agent | undefined): string | null => {
  const status = agent?.agent_status
  return status === 'idle' || status === 'done' ? null : `the chat is ${status ?? 'not running'}`
}

/** The registry gives us a role and session. Ask herdr for the harness without opening a peer's folder. */
export async function promptWhenFree(
  target: ChatTarget, line: string, run: Command, clock: ChatClock,
  options: { wait?: number; retryErrors?: boolean } = {},
): Promise<void> {
  const session = herdrSession(target)
  const agent = (verb: string, ...args: string[]) => runHerdr(run, session, 'agent', verb, target.chatRole, ...args)
  const get = () => (JSON.parse(agent('get')) as { result?: { agent?: Agent } }).result?.agent
  const deadline = clock.now() + (options.wait ?? DEFAULT_WAIT_SECONDS) * 1_000
  const left = () => deadline - clock.now()
  const expired = 'the wait time ran out'
  const check = async (): Promise<string | null> => {
    const initial = get()
    const harness = initial?.agent ?? target.harness
    if (harness && !readsChatBox(harness)) {
      throw new UnsupportedChat(`the ${harness} chat cannot be notified because its input box cannot be read`)
    }
    const why = busy(initial)
    if (why !== null) return why
    if (!harness) return "the chat's input box cannot be read"
    const look = (): string | null => {
      if (left() <= 0) return expired
      const draft = chatDraft(harness, agent('read', '--source', 'recent-unwrapped', '--lines', '200', '--format', 'ansi'))
      if (draft === null) return "the chat's input box is not on screen"
      return draft === '' ? null : "a draft is in the chat's input box"
    }
    const first = look()
    if (first !== null) return first
    const delay = Math.min(LOOK_AGAIN_MS, left())
    if (delay <= 0) return expired
    await clock.sleep(delay)
    if (delay < LOOK_AGAIN_MS) return expired
    const second = look()
    if (second !== null) return second
    if (left() <= 0) return expired
    const final = get()
    if (initial?.agent !== final?.agent) return 'the chat harness changed'
    return busy(final)
  }

  let reason = expired
  while (left() > 0) {
    try {
      const why = await check()
      if (why === null) {
        if (left() <= 0) {
          reason = expired
          break
        }
        agent('prompt', line)
        return
      }
      reason = why
    } catch (error) {
      // Contact retries transport errors. Ask and reply report them with the saved id.
      if (error instanceof UnsupportedChat || !options.retryErrors) throw error
      reason = `the chat could not be reached: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`
    }
    const delay = Math.min(RETRY_MS, left())
    if (delay > 0) await clock.sleep(delay)
  }
  throw new ChatDeferred(reason)
}

export async function contactCommand(argv: readonly string[], deps: ContactDeps = live): Promise<Result> {
  const refused = (why: string): Result => ({ code: 2, stdout: '', stderr: `${why}\n${usage}` })
  let note: string | undefined
  try {
    const { values } = parseArgs({
      args: [...argv],
      options: {
        folder: { type: 'string' }, kind: { type: 'string' }, from: { type: 'string' }, text: { type: 'string' },
        wait: { type: 'string' }, help: { type: 'boolean', short: 'h' },
      },
      allowPositionals: false,
    })
    if (values.help) return { code: 0, stdout: usage, stderr: '' }
    const { folder, kind, from: sender, text } = values
    const wait = Number(values.wait ?? DEFAULT_WAIT_SECONDS)
    if (folder === undefined || folder.trim() === '') return refused('--folder is required')
    if (kind === undefined || !isAskKind(kind)) return refused(`--kind must be one of ${ASK_KINDS.join(', ')}`)
    if (sender === undefined || !isAskSender(sender)) return refused('--from must be your pane id; outside herdr no pane can be answered')
    if (text === undefined || text.trim() === '') return refused('--text is required')
    if (!Number.isFinite(wait) || wait < 0) return refused('--wait is a number of seconds')

    const config = await readConfig(folder)
    const contact: Contact = {
      instance: config.name, kind, sender, session: sessionFromSocket(deps.env['HERDR_SOCKET_PATH']), text: text.trim(),
    }
    const inbox = join(config.folder, 'contact-inbox')
    await mkdir(inbox, { recursive: true })
    // The messages stay out of the instance's history.
    await createFile(join(inbox, '.gitignore'), '*\n')
    // Named by its content, so sending the same message again reuses the copy.
    const id = createHash('sha256').update(JSON.stringify(contact)).digest('hex').slice(0, 16)
    note = join(inbox, `${id}.md`)
    await createFile(note, contactNote(contact, new Date(deps.now()).toISOString()))

    if (!readsChatBox(config.chat.harness)) {
      return {
        code: 1, stdout: '',
        stderr: `not delivered: Positronic cannot see a draft in a ${config.chat.harness} chat, so it types nothing there. Saved to ${note}\n`
          + 'fix: the instance owner declares askRoute in positronic.config.json\n',
      }
    }
    const target = { session: config.session, chatRole: namesFor(config.name).chatPane, harness: config.chat.harness }
    await promptWhenFree(target, contactLine(contact, note), deps.run, deps, { wait, retryErrors: true })
    return { code: 0, stdout: `delivered: ${note}\n`, stderr: '' }
  } catch (error) {
    if (error instanceof ChatDeferred) {
      return { code: CONTACT_DEFERRED, stdout: '', stderr: `not delivered yet: ${error.message}. Saved to ${note}\nfix: run the same command again\n` }
    }
    const saved = note === undefined ? '' : ` Saved to ${note}.`
    return { code: 1, stdout: '', stderr: `${error instanceof Error ? error.message : String(error)}${saved}\n` }
  }
}
