import { execFile } from 'node:child_process'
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
    const { mkdir, writeFile } = await import('node:fs/promises')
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
