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
import type { InstallConfig } from './install-config.js'

const usage = `usage: positronic contact --folder <instance folder> --kind ${ASK_KINDS.join('|')} --from <your pane id> --text=<message> [--wait <seconds>]\n`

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

const live: ContactDeps = { env: process.env, run: command, sleep: ms => setTimeout(ms), now: Date.now }

/** Type the line if the chat is free, and say why when it is not. */
async function attempt(config: InstallConfig, line: string, deps: ContactDeps): Promise<string | null> {
  const session = herdrSession(config)
  const chat = namesFor(config.name).chatPane
  const status = (JSON.parse(runHerdr(deps.run, session, 'agent', 'get', chat)) as { result?: { agent?: { agent_status?: string } } })
    .result?.agent?.agent_status
  if (status !== 'idle' && status !== 'done') return `the chat is ${status ?? 'not running'}`
  const look = (): string | null => chatDraft(config.chat.harness,
    runHerdr(deps.run, session, 'agent', 'read', chat, '--source', 'recent-unwrapped', '--lines', '200', '--format', 'ansi'))
  for (const wait of [LOOK_AGAIN_MS, 0]) {
    const draft = look()
    if (draft === null) return "the chat's input box is not on screen"
    if (draft !== '') return "a draft is in the chat's input box"
    await deps.sleep(wait)
  }
  runHerdr(deps.run, session, 'agent', 'prompt', chat, line)
  return null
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
    const line = contactLine(contact, note)
    const deadline = deps.now() + wait * 1_000
    for (;;) {
      const why = await attempt(config, line, deps).catch((error: unknown) =>
        `the chat could not be reached: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`)
      if (why === null) return { code: 0, stdout: `delivered: ${note}\n`, stderr: '' }
      if (deps.now() >= deadline) {
        return { code: CONTACT_DEFERRED, stdout: '', stderr: `not delivered yet: ${why}. Saved to ${note}\nfix: run the same command again\n` }
      }
      await deps.sleep(RETRY_MS)
    }
  } catch (error) {
    const saved = note === undefined ? '' : ` Saved to ${note}.`
    return { code: 1, stdout: '', stderr: `${error instanceof Error ? error.message : String(error)}${saved}\n` }
  }
}
