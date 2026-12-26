import { execFile } from 'node:child_process'
import { chmod, mkdir, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'
import { scratchDaemon } from './support/scratch-daemon.js'

const bin = fileURLToPath(new URL('../../cli/src/bin.ts', import.meta.url))
const cli = (daemon: Awaited<ReturnType<typeof scratchDaemon>>, ...args: string[]) =>
  promisify(execFile)(process.execPath, ['--import', 'tsx', bin, ...args, '--folder', daemon.folder], {
    env: { ...process.env, HOME: join(daemon.scratch, 'home'), XDG_STATE_HOME: join(daemon.scratch, 'state') },
  })

it('puts a note in the lane wake once', async () => {
  const daemon = await scratchDaemon('note-wake')
  try {
    await expect(cli(daemon, 'note', 'skip', '--lane', 'typo')).rejects.toThrow()
    await cli(daemon, 'note', 'Site', 'first', '--lane', 'night')
    await daemon.session.readInputs()
    await daemon.session.readInputs()
    expect(daemon.sent.filter(text => text.includes('Site first'))).toHaveLength(1)
  } finally {
    await daemon.close()
  }
})

it('retries refused notes and lets only one simultaneous wake take an unscoped note', async () => {
  const daemon = await scratchDaemon('note-retry')
  try {
    const { leaveNote, withWakeNotes } = await import('../../../packages/runtime/src/notes.js')
    await leaveNote(daemon.scratch, 'day', 'day only')
    await leaveNote(daemon.scratch, null, 'either')
    const take = (lane: string) => withWakeNotes(daemon.scratch, lane, async texts => texts)
    await expect(withWakeNotes(daemon.scratch, 'night', async () => { throw new Error('offline') })).rejects.toThrow('offline')
    expect((await Promise.all([take('night'), take('night')])).flat()).toEqual(['either'])
    expect(await take('day')).toEqual(['day only'])
    expect(await take('day')).toEqual([])
  } finally {
    await daemon.close()
  }
})

it('keeps the dated answer, never reuses its number and releases the waiting row', async () => {
  const daemon = await scratchDaemon('question-row')
  try {
    const ask = (...args: string[]) => cli(daemon, 'questions', ...args)
    await ask('add', 'Which site?', '--recommend', 'Small one', '--row', 'build-site')
    expect((await ask()).stdout).toContain('1. Which site?')
    expect((await ask('list')).stdout).toContain('Small one')
    await daemon.add({ id: 'build-site', budget: 1, minutes: 5, lock: null, cwd: daemon.folder, brief: 'Build', agent: { kind: 'claude' } })
    await daemon.session.readInputs()
    const starts = async () => (await daemon.session.nextDecision()).commands.some(command => command.kind === 'start-task')
    for (let i = 0; i < 4; i++) expect(await starts()).toBe(false)
    await ask('answer', '1', '  Large  ')
    await expect(ask('answer', '1', 'Small')).rejects.toThrow()
    expect((await ask()).stdout).not.toContain('Which site?')
    expect((await ask('list', '--all')).stdout).toMatch(/\d{4}-\d\d-\d\dT.*  Large  /)
    expect(await starts() || await starts()).toBe(true)
    await ask('add', 'Ship?', '--recommend', 'Yes')
    expect((await ask()).stdout).toContain('2. Ship?')
  } finally {
    await daemon.close()
  }
})

it('allocates concurrent questions above closed page numbers and waits for both answers', async () => {
  const daemon = await scratchDaemon('two-questions')
  try {
    const { addQuestion, answerQuestion } = await import('../../../packages/runtime/src/questions.js')
    const state = join(daemon.scratch, 'state', 'positronic', 'nova')
    const vault = join(daemon.folder, 'vault')
    await mkdir(vault, { recursive: true })
    await writeFile(join(vault, 'Decisions.md'), '**~~11~~ Closed**')
    const ask = (text: string) => addQuestion(state, vault, { text, recommendation: 'Yes', row: 'publish-site' })
    expect((await Promise.all([ask('Ready?'), ask('Approved?')])).sort()).toEqual([12, 13])
    await cli(daemon, 'questions', 'answer', '12', 'Yes')
    await daemon.add({ id: 'publish-site', budget: 1, minutes: 5, lock: null, cwd: daemon.folder, brief: 'Publish', agent: { kind: 'claude' } })
    await daemon.session.readInputs()
    const starts = async () => (await daemon.session.nextDecision()).commands.some(command => command.kind === 'start-task')
    expect(await starts()).toBe(false)
    await answerQuestion(state, 13, 'Yes')
    expect(await starts() || await starts()).toBe(true)
  } finally {
    await daemon.close()
  }
})

it('reports an unreadable pending note and still delivers the lane wake', async () => {
  const daemon = await scratchDaemon('note-unreadable')
  try {
    const { leaveNote } = await import('../../../packages/runtime/src/notes.js')
    const state = join(daemon.scratch, 'state', 'positronic', 'nova')
    const pending = join(state, 'notes', 'pending')
    await leaveNote(state, 'day', 'Day note')
    const [day] = await readdir(pending)
    await chmod(join(pending, day!), 0o000)
    await leaveNote(state, 'night', 'Night note')
    await daemon.session.readInputs()
    await daemon.session.readInputs()
    expect(daemon.sent.filter(text => text.includes('Night note'))).toHaveLength(1)
    expect(daemon.sent.join(' ')).not.toContain('Day note')
    expect(await readdir(pending)).toEqual([day])
    expect(await daemon.session.log.events()).toContainEqual(expect.objectContaining({
      kind: 'daemon.fault_observed', operation: 'wake note read', code: 'EACCES',
    }))
  } finally {
    await daemon.close()
  }
})

it('admits unrelated work with an unreadable historical answer', async () => {
  const daemon = await scratchDaemon('answer-unreadable')
  try {
    await cli(daemon, 'questions', 'add', 'Ship?', '--recommend', 'Yes')
    await cli(daemon, 'questions', 'answer', '1', 'Yes')
    await daemon.add({ id: 'build-site', budget: 1, minutes: 5, lock: null, cwd: daemon.folder, brief: 'Build', agent: { kind: 'claude' } })
    await daemon.session.readInputs()
    const proposed = await daemon.session.nextDecision()
    const starts = (decision: typeof proposed) => decision.commands.some(command => command.kind === 'start-task')
    expect(starts(proposed)).toBe(true)
    await chmod(join(daemon.scratch, 'state', 'positronic', 'nova', 'questions', '1.answer.json'), 0o000)
    expect.soft(starts(await daemon.session.nextDecision())).toBe(true)
    expect.soft(starts(await daemon.session.admit(proposed))).toBe(true)
    expect.soft(await daemon.session.dispatch(proposed)).toBe('dispatched')
    await expect(cli(daemon, 'questions', 'list', '--all')).rejects.toThrow()
  } finally {
    await daemon.close()
  }
})

it('admits unrelated work beside an unreadable open question that holds no row, and still names it', async () => {
  const daemon = await scratchDaemon('question-unreadable')
  try {
    const file = join(daemon.scratch, 'state', 'positronic', 'nova', 'questions', '1.json')
    await cli(daemon, 'questions', 'add', 'Ship?', '--recommend', 'Yes')
    await cli(daemon, 'questions', 'add', 'Which color?', '--recommend', 'Blue')
    await writeFile(file, 'garbage')
    await daemon.add({ id: 'build-site', budget: 1, minutes: 5, lock: null, cwd: daemon.folder, brief: 'Build', agent: { kind: 'claude' } })
    await daemon.session.readInputs()
    const proposed = await daemon.session.nextDecision()
    expect(proposed.commands).toContainEqual(expect.objectContaining({ kind: 'start-task' }))
    expect(await daemon.session.dispatch(proposed)).toBe('dispatched')
    const listed = (await cli(daemon, 'questions')).stdout
    expect(listed).toContain(`1. Cannot be read: ${file}`)
    expect(listed).toContain('2. Which color?')
  } finally {
    await daemon.close()
  }
})

it('holds a row that a question added without one was later edited to name', async () => {
  const daemon = await scratchDaemon('question-edited')
  try {
    const { addQuestion, listRowQuestions } = await import('../../../packages/runtime/src/questions.js')
    await addQuestion(daemon.scratch, daemon.folder, { text: 'Which site?', recommendation: 'Small one', row: null })
    await writeFile(join(daemon.scratch, 'questions', '1.json'),
      JSON.stringify({ text: 'Which site?', recommendation: 'Small one', row: 'build-site' }))
    // Only a file closes a question.
    await mkdir(join(daemon.scratch, 'questions', '1.answer.json'))
    expect(await listRowQuestions(daemon.scratch)).toEqual([{ id: 1, row: 'build-site' }])
  } finally {
    await daemon.close()
  }
})

it('starts nothing while an unreadable open question may hold a row', async () => {
  const daemon = await scratchDaemon('row-question-unreadable')
  try {
    await cli(daemon, 'questions', 'add', 'Which site?', '--recommend', 'Small one', '--row', 'build-site')
    await writeFile(join(daemon.scratch, 'state', 'positronic', 'nova', 'questions', '1.json'), 'garbage')
    await daemon.add({ id: 'build-site', budget: 1, minutes: 5, lock: null, cwd: daemon.folder, brief: 'Build', agent: { kind: 'claude' } })
    await daemon.session.readInputs()
    expect((await daemon.session.nextDecision()).commands).toEqual([])
    expect(await daemon.session.log.events()).toContainEqual(expect.objectContaining({
      kind: 'daemon.fault_observed', operation: 'admission decision', message: expect.stringContaining('1.json'),
    }))
  } finally {
    await daemon.close()
  }
})

it.each([
  ['1. Earlier decision\n2. Other', 3],
  ['1) Earlier decision\n2) Other', 3],
  ['**~~100000~~ Closed**', 100001],
  ['**2** Open\n\n**123456789012345678901**', 3],
  ['**9007199254740991**', 1],
  ['**999999999** Last\n\n**1000000000** Past it', 1000000001],
])('reserves existing decision numbers in %s', async (page, next) => {
  const daemon = await scratchDaemon('question-page-number')
  try {
    const { addQuestion } = await import('../../../packages/runtime/src/questions.js')
    const vault = join(daemon.folder, 'vault')
    await mkdir(vault, { recursive: true })
    await writeFile(join(vault, 'Decisions.md'), page)
    const state = join(daemon.scratch, 'state', 'positronic', 'nova')
    expect(await addQuestion(state, vault, { text: 'Ship?', recommendation: 'Yes', row: null })).toBe(next)
  } finally {
    await daemon.close()
  }
})
