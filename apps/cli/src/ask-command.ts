import { mkdir, realpath } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { parseArgs } from 'node:util'

import { instanceId, mayAsk } from '@positronic/deciding'
import {
  AskRefused, AskUndelivered, answerAsk, readAsk, readInboxNoteInstanceFromList, repository,
  sendAsk, writeNote,
} from '@positronic/runtime'
import type { AskAuthorizer, AskDependencies } from '@positronic/runtime'
import { ChatDeferred, CONTACT_DEFERRED, UnsupportedChat, liveClock, promptWhenFree } from './contact-command.js'
import type { ChatClock } from './contact-command.js'
import { command } from './command.js'
import type { Command } from './command.js'
import { readInstanceList } from './instance-list.js'
import type { Env, Result } from './control.js'
import { readConfig } from './install-config.js'

const usage = (verb: 'ask' | 'reply'): string => verb === 'ask'
  ? 'usage: positronic ask --folder <instance folder> --to <instance name> [--from <sender>] [--kind <needs-info|blocked|done>] [--id <ask id to retry>] [--note] --message <question>\n'
  : 'usage: positronic reply --folder <instance folder> --id <ask id> --message <answer>\n'

const dependencies = (home: string, env: Env, id: string, run: Command, clock: ChatClock): AskDependencies => {
  const state = env['XDG_STATE_HOME']
  const stateHome = state !== undefined && isAbsolute(state) ? state : join(home, '.local', 'state')
  return {
    stateRoot: join(stateHome, 'positronic'),
    readInstanceList: () => readInstanceList(home, env),
    files: {
      read: path => repository('ask').read(path),
      create: (path, record) => repository('ask').create(path, record),
      write: (path, record) => repository('ask').write(path, record),
      ensureDirectory: path => mkdir(path, { recursive: true }).then(() => undefined),
    },
    send: (to, line) => promptWhenFree(to, line, run, clock),
    id: () => id,
  }
}

const reportKinds = ['needs-info', 'blocked', 'done'] as const
type ReportKind = typeof reportKinds[number]
interface Report { kind: ReportKind; message: string }

const reportKind = (value: string): ReportKind => {
  if (!(reportKinds as readonly string[]).includes(value)) {
    throw new Error(`--kind must be one of ${reportKinds.join(', ')}`)
  }
  return value as ReportKind
}

// A report keeps its kind inside the saved prompt, so the saved record alone says what a retry
// must deliver. Only that exact shape counts as a report; any other text is a plain question.
const encodeReport = (report: Report): string => JSON.stringify({ kind: report.kind, message: report.message })

const decodeReport = (prompt: string): Report | null => {
  try {
    const value: unknown = JSON.parse(prompt)
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
    const { kind, message, ...rest } = value as Record<string, unknown>
    if (Object.keys(rest).length > 0 || typeof kind !== 'string' || typeof message !== 'string') return null
    if (!(reportKinds as readonly string[]).includes(kind)) return null
    return { kind: kind as ReportKind, message }
  } catch {
    return null
  }
}

// The default route's line carries the saved prompt; show the report's own text and kind instead.
// Replacement functions keep `$&` and the like in the message from acting as patterns.
const labeledLine = (line: string, prompt: string): string => {
  const report = decodeReport(prompt)
  if (report === null) return line
  return line
    .replace(prompt, () => report.message)
    .replace(/^(ASK [^ ]+ \[[^\]]+)/, (_, head: string) => `${head}; kind ${report.kind}`)
}

const required = (value: string | undefined, flag: string): string => {
  if (value === undefined || value.trim() === '') throw new Error(`${flag} is required`)
  return value
}

// Runs on the entries sendAsk delivers to, so a changed registry cannot reuse an earlier check.
const authorize: AskAuthorizer = (sender, target) => {
  const decision = mayAsk(
    { id: instanceId(sender.name) },
    { id: instanceId(target.name), asksFrom: target.asks.from.map(instanceId) },
    // A plain ask carries no specific record. Keep the asks.from gate here and let the target's
    // received ask carry the requesting client's record scope instead of marking every ask shared.
    { record: {} },
  )
  return decision.allowed ? null : `ask refused by ${decision.rule}: ${sender.name} may not ask ${target.name}`
}

const sameFolder = async (registered: string, given: string): Promise<boolean> => {
  const canonical = (path: string) => realpath(path).catch(() => null)
  const [left, right] = await Promise.all([canonical(registered), canonical(given)])
  return left !== null && left === right
}

export async function askCommand(
  verb: 'ask' | 'reply',
  argv: readonly string[],
  home = homedir(),
  env: Env = process.env,
  run: Command = command,
  clock: ChatClock = liveClock,
): Promise<Result> {
  let id: string = randomUUID()
  try {
    const parsed = parseArgs({
      args: [...argv],
      options: {
        folder: { type: 'string' }, to: { type: 'string' }, id: { type: 'string' },
        from: { type: 'string' }, kind: { type: 'string' }, message: { type: 'string' },
        note: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
      },
      allowPositionals: false,
    })
    if (parsed.values.help) return { code: 0, stdout: usage(verb), stderr: '' }
    if (verb === 'ask' && parsed.values.id !== undefined) id = parsed.values.id
    const folder = required(parsed.values.folder, '--folder')
    const message = required(parsed.values.message, '--message')
    const kind = verb === 'ask' && parsed.values.kind !== undefined ? reportKind(parsed.values.kind) : undefined
    const config = await readConfig(folder)
    const list = await readInstanceList(home, env)
    const current = list.instances.find(instance => instance.name === config.name && instance.session === config.session)
    if (current === undefined) throw new Error(`unregistered ${verb} instance: ${config.name}`)
    // A config names its instance; only the registered folder proves it is that instance.
    if (!(await sameFolder(current.folder, folder))) {
      throw new Error(`${verb} instance ${current.name} is registered at another folder`)
    }
    const deps = dependencies(home, env, id, run, clock)
    if (verb === 'ask') {
      const sender = parsed.values.from
      if (sender !== undefined && sender !== current.name) {
        throw new Error(`--from ${sender} does not match this instance ${current.name}`)
      }
      const to = required(parsed.values.to, '--to')
      if (parsed.values.note) {
        if (kind !== undefined) throw new Error('--note does not take --kind: a note reaches no chat')
        const state = env['XDG_STATE_HOME']
        const stateHome = state !== undefined && isAbsolute(state) ? state : join(home, '.local', 'state')
        const note = await writeNote(
          current.name,
          to,
          message,
          readInboxNoteInstanceFromList(
            () => readInstanceList(home, env),
            (instance) => join(stateHome, 'positronic', instance.name),
          ),
        )
        return { code: 0, stdout: `${note.id}\n`, stderr: '' }
      }
      let prompt = kind === undefined ? message : encodeReport({ kind, message })
      if (kind === undefined) {
        const saved = parsed.values.id === undefined ? null : await readAsk(current.name, id, deps)
        // A retry that leaves out the kind finishes the saved report rather than a plain question.
        if (saved !== null && decodeReport(saved.prompt)?.message === message) prompt = saved.prompt
        // Only --kind saves this form, so a saved prompt in it is always a report.
        else if (decodeReport(message) !== null && saved?.prompt !== message) {
          throw new Error('--message is in the saved form of a report: pass its text with --kind')
        }
      }
      const sent = await sendAsk(current, to, prompt, {
        ...deps, send: (target, line) => deps.send(target, labeledLine(line, prompt)),
      }, authorize)
      return { code: 0, stdout: `${sent.id}\n`, stderr: '' }
    }
    const answered = await answerAsk(current, required(parsed.values.id, '--id'), message, deps)
    return { code: 0, stdout: `${answered.id}\n`, stderr: '' }
  } catch (error) {
    if (error instanceof AskUndelivered) {
      if (error.cause instanceof UnsupportedChat) {
        return { code: 1, stdout: '', stderr: `${verb} ${error.id} saved: ${error.cause.message}\n` }
      }
      const code = error.cause instanceof ChatDeferred ? CONTACT_DEFERRED : 1
      return { code, stdout: '', stderr: `${error.message}\nfix: run the same ${verb} again with --id ${error.id}\n` }
    }
    if (error instanceof AskRefused) return { code: 1, stdout: '', stderr: `ask ${id} refused: ${error.message}\n` }
    return { code: 1, stdout: '', stderr: `${String(error)}\n${usage(verb)}` }
  }
}
