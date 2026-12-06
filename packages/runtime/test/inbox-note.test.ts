import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { describe, expect, it } from 'vitest'
import { readInstanceList } from '../../../apps/cli/src/instance-list.js'

import {
  fileNotes,
  readInboxNoteInstanceFromList,
  writeNote,
  type InboxNoteInstance,
} from '../src/inbox-note.js'
import { useRoot } from './helpers.js'

const box = useRoot()

const makeInstance = async (
  name: string,
  asksFrom: readonly string[] = [],
): Promise<InboxNoteInstance> => {
  const folder = join(box.root, name)
  const stateFolder = join(folder, 'state')
  const repo = join(folder, 'repo')
  await mkdir(stateFolder, { recursive: true })
  await mkdir(repo, { recursive: true })
  await writeFile(join(repo, 'existing.txt'), `repo for ${name}\n`)
  return { name, stateFolder, repo, asksFrom }
}

const filesIn = async (folder: string): Promise<string[]> => {
  try {
    return await readdir(folder)
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return []
    throw error
  }
}

const writeMachineInstanceList = async (path: string, instance: InboxNoteInstance): Promise<void> => {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, `${JSON.stringify({
    instances: [{
      name: instance.name,
      folder: instance.repo,
      session: instance.name,
      socket: join(dirname(path), 'herdr.sock'),
      chatRole: instance.name,
      asks: { from: instance.asksFrom },
    }],
  })}\n`)
}

const machineInboxReader = (home: string, stateBase: string) => readInboxNoteInstanceFromList(
  () => readInstanceList(home, { XDG_STATE_HOME: stateBase }),
  (instance) => join(stateBase, 'positronic', instance.name),
)

describe('inbox notes', () => {
  it('writes to a named instance found by the machine list reader without changing its repo', async () => {
    const asker = await makeInstance('asker')
    const target = await makeInstance('target', [asker.name])
    const stateBase = join(box.root, 'xdg-state')
    const targetStateFolder = join(stateBase, 'positronic', target.name)
    const listPath = join(stateBase, 'positronic', 'machine', 'instances.json')
    await writeMachineInstanceList(listPath, {
      name: target.name,
      stateFolder: targetStateFolder,
      repo: target.repo,
      asksFrom: [asker.name],
    })
    const before = await readFile(join(target.repo, 'existing.txt'))
    const readInstance = machineInboxReader(box.root, stateBase)

    const note = await writeNote(asker.name, target.name, 'Please review this.', readInstance)

    expect(await filesIn(join(targetStateFolder, 'inbox'))).toEqual([`${note.id}.json`])
    expect(await readFile(join(target.repo, 'existing.txt'))).toEqual(before)
    expect(await filesIn(target.repo)).toEqual(['existing.txt'])
  })

  it('writes to and files through the target state folder without changing its repo', async () => {
    const asker = await makeInstance('asker')
    const target = await makeInstance('target', [asker.name])
    const before = await readFile(join(target.repo, 'existing.txt'))
    const readInstance = async (name: string): Promise<InboxNoteInstance | null> =>
      name === target.name ? target : null

    const note = await writeNote(asker.name, target.name, 'Please review this.', readInstance)
    expect(note).toMatchObject({ from: asker.name, to: target.name, text: 'Please review this.' })
    expect(note.id).toBeTruthy()
    expect(note.when).toBeTruthy()
    expect(await filesIn(join(target.stateFolder, 'inbox'))).toEqual([`${note.id}.json`])

    await fileNotes(target)

    expect(await filesIn(join(target.stateFolder, 'inbox'))).toEqual([])
    expect(await filesIn(join(target.stateFolder, 'records', 'intake'))).toEqual([`${note.id}.json`])
    expect(await readFile(join(target.stateFolder, 'records', 'intake', `${note.id}.json`), 'utf8'))
      .toContain('Please review this.')
    expect(await readFile(join(target.repo, 'existing.txt'))).toEqual(before)
    expect(await filesIn(target.repo)).toEqual(['existing.txt'])
  })

  it('refuses an asker not named in the target config', async () => {
    const target = await makeInstance('target')
    const readInstance = async (): Promise<InboxNoteInstance> => target

    await expect(writeNote('stranger', target.name, 'No access.', readInstance))
      .rejects.toThrow(/not allowed/)
    expect(await filesIn(join(target.stateFolder, 'inbox'))).toEqual([])
  })

  it('files a note only once when called repeatedly', async () => {
    const target = await makeInstance('target')
    const note = {
      id: 'note-1', from: 'asker', to: target.name,
      when: '2026-10-14T12:00:00.000Z', text: 'One time.',
    }
    const inbox = join(target.stateFolder, 'inbox')
    await mkdir(inbox)
    await writeFile(join(inbox, `${note.id}.json`), `${JSON.stringify(note)}\n`)

    await fileNotes(target)
    await fileNotes(target)

    expect(await filesIn(join(target.stateFolder, 'records', 'intake'))).toEqual(['note-1.json'])
    expect(await filesIn(inbox)).toEqual([])
  })

  it('does not read a half-written draft in the inbox', async () => {
    const target = await makeInstance('target')
    const inbox = join(target.stateFolder, 'inbox')
    await mkdir(inbox)
    await writeFile(join(inbox, '.note-1.json.123-abcd.tmp'), '{"id":"note-1"')

    await fileNotes(target)

    expect(await filesIn(join(target.stateFolder, 'records', 'intake'))).toEqual([])
    expect(await filesIn(inbox)).toEqual(['.note-1.json.123-abcd.tmp'])
  })

  it('leaves malformed visible notes in the inbox instead of filing them', async () => {
    const target = await makeInstance('target')
    const inbox = join(target.stateFolder, 'inbox')
    await mkdir(inbox)
    await writeFile(join(inbox, 'note-1.json'), '{"id":"note-1"')

    await expect(fileNotes(target)).rejects.toThrow(/invalid inbox note/)
    expect(await filesIn(inbox)).toEqual(['note-1.json'])
  })
})

describe('inbox note archive collisions', () => {
  const stage = async (text: string) => {
    const target = await makeInstance('target')
    const note = { id: 'note-1', from: 'asker', to: target.name, when: '2026-10-14T12:00:00.000Z', text }
    const inbox = join(target.stateFolder, 'inbox')
    const records = join(target.stateFolder, 'records', 'intake')
    await mkdir(inbox)
    await mkdir(records, { recursive: true })
    await writeFile(join(inbox, 'note-1.json'), `${JSON.stringify(note)}\n`)
    return { target, note, inbox, records }
  }

  it('finishes a retry when the same note is already filed', async () => {
    const { target, note, inbox, records } = await stage('One time.')
    await fileNotes(target)
    const filed = await readFile(join(records, 'note-1.json'), 'utf8')
    await writeFile(join(inbox, 'note-1.json'), `${JSON.stringify(note)}\n`)

    expect(await fileNotes(target)).toEqual([note])
    expect(await filesIn(inbox)).toEqual([])
    expect(await readFile(join(records, 'note-1.json'), 'utf8')).toBe(filed)
  })

  it('keeps an incoming note whose id is filed with different content', async () => {
    const { target, note, inbox, records } = await stage('The new note.')
    const old = `${JSON.stringify({ ...note, text: 'The old note.' }, null, 2)}\n`
    await writeFile(join(records, 'note-1.json'), old)

    await expect(fileNotes(target)).rejects.toThrow(/conflicting intake record/)
    expect(await filesIn(inbox)).toEqual(['note-1.json'])
    expect(await readFile(join(records, 'note-1.json'), 'utf8')).toBe(old)
  })

  it('keeps an incoming note whose filed record is unreadable', async () => {
    const { target, inbox, records } = await stage('The new note.')
    await writeFile(join(records, 'note-1.json'), '{"id":"note-1"')

    await expect(fileNotes(target)).rejects.toThrow(/conflicting intake record/)
    expect(await filesIn(inbox)).toEqual(['note-1.json'])
    expect(await readFile(join(records, 'note-1.json'), 'utf8')).toBe('{"id":"note-1"')
  })
})

describe('inbox notes through a bad instance list', () => {
  const stateBase = () => join(box.root, 'xdg-state')
  const listPath = () => join(stateBase(), 'positronic', 'machine', 'instances.json')
  const entry = (name: string, folder: string, from: readonly string[]) => ({
    name, folder, session: name, socket: join(box.root, `${name}.sock`), chatRole: name, asks: { from },
  })
  const writeList = async (body: string): Promise<void> => {
    await mkdir(dirname(listPath()), { recursive: true })
    await writeFile(listPath(), body)
  }
  const expectNoInbox = async (): Promise<void> => {
    expect(await filesIn(join(stateBase(), 'positronic'))).toEqual(['machine'])
  }

  it('refuses a target name listed twice and writes neither inbox', async () => {
    const first = await makeInstance('first')
    const second = await makeInstance('second')
    await writeList(`${JSON.stringify({
      instances: [entry('target', first.repo, ['asker']), entry('target', second.repo, ['asker'])],
    })}\n`)

    await expect(writeNote('asker', 'target', 'Which one?', machineInboxReader(box.root, stateBase())))
      .rejects.toThrow(/ambiguous target instance: target/)
    await expectNoInbox()
  })

  it('refuses a target missing from the list and writes no inbox', async () => {
    const other = await makeInstance('other')
    await writeList(`${JSON.stringify({ instances: [entry('other', other.repo, ['asker'])] })}\n`)

    await expect(writeNote('asker', 'target', 'Anyone?', machineInboxReader(box.root, stateBase())))
      .rejects.toThrow(/unknown target instance: target/)
    await expectNoInbox()
  })

  it('refuses a reader that answers with another instance and writes no inbox', async () => {
    const other = await makeInstance('other', ['asker'])
    await writeList('{"instances":[]}\n')

    await expect(writeNote('asker', 'target', 'Wrong one.', async () => other))
      .rejects.toThrow(/unknown target instance: target/)
    expect(await filesIn(join(other.stateFolder, 'inbox'))).toEqual([])
  })

  it('raises on a corrupt list and writes no inbox', async () => {
    await writeList('{"instances":[')

    await expect(writeNote('asker', 'target', 'Corrupt.', machineInboxReader(box.root, stateBase())))
      .rejects.toThrow()
    await expectNoInbox()
  })

  it('raises when the state folder cannot be resolved and writes no inbox', async () => {
    const target = await makeInstance('target')
    await writeList(`${JSON.stringify({ instances: [entry('target', target.repo, ['asker'])] })}\n`)
    const readInstance = readInboxNoteInstanceFromList(
      () => readInstanceList(box.root, { XDG_STATE_HOME: stateBase() }),
      () => { throw new Error('no state folder policy') },
    )

    await expect(writeNote('asker', 'target', 'Nowhere.', readInstance)).rejects.toThrow(/no state folder policy/)
    await expectNoInbox()
    expect(await filesIn(target.repo)).toEqual(['existing.txt'])
  })
})
