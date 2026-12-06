import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { briefText, taskPromptText } from '../src/task-prompt.js'

const scratches: string[] = []
afterEach(async () => { await Promise.all(scratches.splice(0).map((path) => rm(path, { recursive: true, force: true }))) })

async function instance(): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), 'positronic-task-prompt-'))
  scratches.push(folder)
  await mkdir(join(folder, 'queue', 'briefs'), { recursive: true })
  await writeFile(join(folder, 'queue', 'briefs', 'walk-row.md'), '# Walk the map\n\nGoal: walk it.\n')
  return folder
}

describe('a task prompt', () => {
  it('sends the text of a brief file named relative to the instance, under its full path', async () => {
    const folder = await instance()
    const path = join(folder, 'queue', 'briefs', 'walk-row.md')
    expect(await briefText('queue/briefs/walk-row.md', folder)).toBe(`Your brief, from ${path}:\n\n# Walk the map\n\nGoal: walk it.`)
    expect(await briefText(path, '/elsewhere')).toContain('Goal: walk it.')
  })

  it('sends any other brief as written, and a missing file as its path', async () => {
    const folder = await instance()
    expect(await briefText('Walk the map and report.', folder)).toBe('Walk the map and report.')
    expect(await briefText('queue/briefs/gone.md', folder)).toBe('queue/briefs/gone.md')
    expect(await briefText('queue/briefs', folder)).toBe('queue/briefs')
  })

  it('opens with the instance task text, then the fragments the row selects, then the brief', async () => {
    const folder = await instance()
    const prompt = await taskPromptText('queue/briefs/walk-row.md', { declared: ['film'] }, folder, {
      task: 'The sentinel is the only evidence you finished.',
      fragments: { film: 'Encode with the house settings.', 'game-code': 'Not this one.' },
    })
    expect(prompt.indexOf('The sentinel is the only evidence')).toBe(0)
    expect(prompt.indexOf('Encode with the house settings.')).toBeGreaterThan(0)
    expect(prompt.indexOf('Encode with the house settings.')).toBeLessThan(prompt.indexOf('Goal: walk it.'))
    expect(prompt).not.toContain('Not this one.')
  })

  it('names the task it starts, after the fragments and before the brief, so a contract that says <task-id> can be followed', async () => {
    const folder = await instance()
    const prompt = await taskPromptText('queue/briefs/walk-row.md', { declared: ['film'] }, folder, {
      task: 'Write the sentinel for <task-id>.',
      fragments: { film: 'Encode with the house settings.' },
    }, 'walk-row')
    const named = prompt.indexOf('You are the agent for task walk-row.')
    expect(named).toBeGreaterThan(prompt.indexOf('Encode with the house settings.'))
    expect(named).toBeLessThan(prompt.indexOf('Your brief, from'))
  })

  it('is the brief and its fragments alone when the instance sets no prompts', async () => {
    const folder = await instance()
    expect(await taskPromptText('Do it.', {}, folder)).toBe('Do it.')
  })

  // Set POSITRONIC_ADOPTED_FOLDER to an adopted instance's folder; its live queue rows are read, never written.
  const adopted = process.env['POSITRONIC_ADOPTED_FOLDER']
  it.skipIf(adopted === undefined)('sends the text of every brief file a live queue row names', async () => {
    const folder = adopted!
    const lanes = (await readdir(join(folder, 'queue'), { withFileTypes: true })).filter((entry) => entry.isDirectory())
    const briefs: string[] = []
    for (const lane of lanes) {
      for (const name of (await readdir(join(folder, 'queue', lane.name))).filter((file) => file.endsWith('.json'))) {
        const parsed = JSON.parse(await readFile(join(folder, 'queue', lane.name, name), 'utf8')) as unknown
        const rows = Array.isArray(parsed) ? parsed : (parsed as { tasks?: unknown[] }).tasks ?? []
        for (const row of rows) if (typeof (row as { brief?: unknown }).brief === 'string') briefs.push((row as { brief: string }).brief)
      }
    }
    let read = 0
    for (const brief of briefs) {
      const text = await readFile(join(folder, brief), 'utf8').catch(() => null)
      if (text === null) continue
      read += 1
      expect(await briefText(brief, folder), brief).toBe(`Your brief, from ${join(folder, brief)}:\n\n${text.trimEnd()}`)
    }
    expect(read).toBeGreaterThan(0)
  })
})
