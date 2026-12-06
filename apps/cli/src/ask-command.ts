import { mkdir, realpath } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { parseArgs } from 'node:util'

import { instanceId, mayAsk } from '@positronic/deciding'
import {
  AskRefused, AskUndelivered, answerAsk, herdrSession, readInboxNoteInstanceFromList, repository, runHerdr, sendAsk,
  writeNote,
} from '@positronic/runtime'
import type { AskAuthorizer, AskDependencies } from '@positronic/runtime'
import { command } from './command.js'
import type { Command } from './command.js'
import { readInstanceList } from './instance-list.js'
import type { Env, Result } from './control.js'
import { readConfig } from './install-config.js'

const usage = (verb: 'ask' | 'reply'): string => verb === 'ask'
  ? 'usage: positronic ask --folder <instance folder> --to <instance name> [--id <ask id to retry>] [--note] --message <question>\n'
  : 'usage: positronic reply --folder <instance folder> --id <ask id> --message <answer>\n'

const dependencies = (home: string, env: Env, id: string, run: Command): AskDependencies => {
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
    // The target's chat role in its own herdr session, as first-wake prompts an instance's chat.
    send: async (to, line) => { runHerdr(run, herdrSession(to), 'agent', 'prompt', to.chatRole, line) },
    id: () => id,
  }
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
): Promise<Result> {
  let id: string = randomUUID()
  try {
    const parsed = parseArgs({
      args: [...argv],
      options: {
        folder: { type: 'string' }, to: { type: 'string' }, id: { type: 'string' },
        message: { type: 'string' }, note: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
      },
      allowPositionals: false,
    })
    if (parsed.values.help) return { code: 0, stdout: usage(verb), stderr: '' }
    if (verb === 'ask' && parsed.values.id !== undefined) id = parsed.values.id
    const folder = required(parsed.values.folder, '--folder')
    const message = required(parsed.values.message, '--message')
    const config = await readConfig(folder)
    const list = await readInstanceList(home, env)
    const current = list.instances.find(instance => instance.name === config.name && instance.session === config.session)
    if (current === undefined) throw new Error(`unregistered ${verb} instance: ${config.name}`)
    // A config names its instance; only the registered folder proves it is that instance.
    if (!(await sameFolder(current.folder, folder))) {
      throw new Error(`${verb} instance ${current.name} is registered at another folder`)
    }
    const deps = dependencies(home, env, id, run)
    if (verb === 'ask') {
      const to = required(parsed.values.to, '--to')
      if (parsed.values.note) {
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
      const sent = await sendAsk(current, to, message, deps, authorize)
      return { code: 0, stdout: `${sent.id}\n`, stderr: '' }
    }
    const answered = await answerAsk(current, required(parsed.values.id, '--id'), message, deps)
    return { code: 0, stdout: `${answered.id}\n`, stderr: '' }
  } catch (error) {
    if (error instanceof AskUndelivered) {
      return { code: 1, stdout: '', stderr: `${error.message}\nfix: run the same ${verb} again with --id ${error.id}\n` }
    }
    if (error instanceof AskRefused) return { code: 1, stdout: '', stderr: `ask ${id} refused: ${error.message}\n` }
    return { code: 1, stdout: '', stderr: `${String(error)}\n${usage(verb)}` }
  }
}
