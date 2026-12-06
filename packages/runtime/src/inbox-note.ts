import { randomUUID } from 'node:crypto'
import { mkdir, readdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import type { InstanceList, MachineInstance } from '@positronic/records'

import { createFile, readText } from './files.js'

/** A note passed between instances without granting the asker repo access. */
export type InboxNote = {
  readonly id: string
  readonly from: string
  readonly to: string
  readonly when: string
  readonly text: string
}

/** The part of an instance-list entry needed by the inbox note boundary. */
export type InboxNoteInstance = {
  readonly name: string
  readonly stateFolder: string
  readonly repo: string
  /** The instance-list entry's `asks.from` allowlist. */
  readonly asksFrom: readonly string[]
}

/** The smallest reader needed from the machine's instance list. */
export type ReadInboxNoteInstance = (name: string) => Promise<InboxNoteInstance | null>

/** Read the machine's validated list of installed instances. */
export type ReadInboxNoteInstanceList = () => Promise<InstanceList>

/** Resolve an instance's state folder without coupling runtime to a CLI path policy. */
export type InboxNoteStateFolder = (instance: MachineInstance) => string

/** Adapt the machine list reader to the note writer's narrow instance reader. */
export const readInboxNoteInstanceFromList = (
  readInstanceList: ReadInboxNoteInstanceList,
  stateFolderFor: InboxNoteStateFolder,
): ReadInboxNoteInstance => async (name) => {
  const matches = (await readInstanceList()).instances.filter((entry) => entry.name === name)
  if (matches.length > 1) throw new Error(`ambiguous target instance: ${name} is listed ${matches.length} times`)
  const [instance] = matches
  if (!instance) return null
  return {
    name: instance.name,
    stateFolder: stateFolderFor(instance),
    repo: instance.folder,
    asksFrom: instance.asks.from,
  }
}

const inboxPath = (instance: InboxNoteInstance): string => join(instance.stateFolder, 'inbox')
const intakePath = (instance: InboxNoteInstance): string => join(instance.stateFolder, 'records', 'intake')
const notePath = (folder: string, id: string): string => join(folder, `${id}.json`)

const serialize = (note: InboxNote): string => `${JSON.stringify(note, null, 2)}\n`

const isMissing = (thrown: unknown): boolean =>
  typeof thrown === 'object' && thrown !== null && 'code' in thrown && thrown.code === 'ENOENT'

const readInbox = async (folder: string): Promise<string[]> => {
  try {
    return (await readdir(folder)).filter((name) => /^[A-Za-z0-9_-]+\.json$/.test(name)).sort()
  } catch (thrown: unknown) {
    if (isMissing(thrown)) return []
    throw thrown
  }
}

const parseNote = (path: string, raw: string, target: string): InboxNote => {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    throw new Error(`invalid inbox note at ${path}: not JSON`)
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`invalid inbox note at ${path}: expected an object`)
  }
  const note = value as Record<string, unknown>
  const keys = Object.keys(note).sort()
  if (
    keys.join(',') !== 'from,id,text,to,when' ||
    typeof note.id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(note.id) ||
    typeof note.from !== 'string' || note.from.length === 0 ||
    typeof note.to !== 'string' || note.to !== target ||
    typeof note.when !== 'string' || Number.isNaN(Date.parse(note.when)) ||
    typeof note.text !== 'string' || note.text.length === 0
  ) {
    throw new Error(`invalid inbox note at ${path}: fields do not match the inbox note shape`)
  }
  return {
    id: note.id,
    from: note.from,
    to: note.to,
    when: note.when,
    text: note.text,
  }
}

/**
 * Write one note to the target's state folder. The caller supplies an injected
 * machine instance-list reader; this function never opens the target repo.
 */
export const writeNote = async (
  from: string,
  target: string,
  text: string,
  readInstance: ReadInboxNoteInstance,
): Promise<InboxNote> => {
  if (from.length === 0 || target.length === 0 || text.length === 0) {
    throw new Error('inbox note requires a sender, target, and nonempty text')
  }
  const instance = await readInstance(target)
  if (instance === null || instance.name !== target) throw new Error(`unknown target instance: ${target}`)
  if (!instance.asksFrom.includes(from)) throw new Error(`asker ${from} is not allowed by instance ${target}`)

  const note: InboxNote = {
    id: randomUUID(),
    from,
    to: target,
    when: new Date().toISOString(),
    text,
  }
  const inbox = inboxPath(instance)
  await mkdir(inbox, { recursive: true })
  const created = await createFile(notePath(inbox, note.id), serialize(note))
  if (!created) throw new Error(`inbox note id already exists: ${note.id}`)
  return note
}

/** File every complete inbox note into the target's own state records once. */
export const fileNotes = async (instance: InboxNoteInstance): Promise<readonly InboxNote[]> => {
  const inbox = inboxPath(instance)
  const records = intakePath(instance)
  const filed: InboxNote[] = []
  for (const name of await readInbox(inbox)) {
    const source = join(inbox, name)
    const raw = await readText(source)
    if (raw === null) continue
    const note = parseNote(source, raw, instance.name)
    if (name !== `${note.id}.json`) throw new Error(`invalid inbox note filename: ${name}`)

    await mkdir(records, { recursive: true })
    const record = notePath(records, note.id)
    if (!(await createFile(record, serialize(note))) && (await readText(record)) !== serialize(note)) {
      throw new Error(`conflicting intake record at ${record}: kept ${source} in the inbox`)
    }
    await unlink(source)
    filed.push(note)
  }
  return filed
}
