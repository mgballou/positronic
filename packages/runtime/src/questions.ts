import { mkdir, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { RecordUnreadable } from './errors.js'
import { createFile, readText } from './files.js'
import { recordFile } from './repository.js'

const words = z.string().regex(/\S/)
const question = z.strictObject({ text: words, recommendation: words, row: words.nullable() })
const questions = recordFile(question)
const answers = recordFile(z.strictObject({ text: words, at: z.iso.datetime() }))

/** Numbers past this are dates, amounts or damage, not the last question asked. */
const LAST_NUMBER = 999_999_999

/** Stands beside a question that holds no row, so admission knows it when the question cannot be read. */
const holdsNoRow = (id: number) => `${id}.no-row`

function questionFiles(folder: string) {
  return readdir(folder, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return []
    throw error
  })
}

function numbers(files: readonly string[]): number[] {
  return files.filter(file => /^[1-9]\d*\.json$/.test(file))
    .map(file => Number(file.slice(0, -5))).sort((a, b) => a - b)
}

// Keep both records forever. Atomic creation settles simultaneous adds and answers.
export async function addQuestion(state: string, vault: string, value: z.infer<typeof question>): Promise<number> {
  const folder = join(state, 'questions')
  await mkdir(folder, { recursive: true })
  const taken = new Set(numbers((await questionFiles(folder)).map(file => file.name)))
  // Recaps key decisions by number, including those already on the page.
  const page = await readText(join(vault, 'Decisions.md')) ?? ''
  for (const match of page.matchAll(/^[ \t]*(?:\*\*[ \t]*(?:~~[ \t]*)?(\d+)(?!\d)|(\d+)[.)](?=[ \t]|$))/gm)) {
    taken.add(Number(match[1] ?? match[2]))
  }
  let id = [...taken].reduce((last, number) => number > last && number <= LAST_NUMBER ? number : last, 0) + 1
  while (taken.has(id) || !await questions.create(join(folder, `${id}.json`), value)) id++
  // The question is saved. Without the marker, admission treats it as one that may hold a row.
  if (value.row === null) await createFile(join(folder, holdsNoRow(id)), '').catch(() => undefined)
  return id
}

export async function answerQuestion(state: string, id: number, text: string): Promise<void> {
  const folder = join(state, 'questions')
  if (!Number.isSafeInteger(id) || id < 1 || !await questions.read(join(folder, `${id}.json`))) {
    throw new Error('Unknown question')
  }
  if (!await answers.create(join(folder, `${id}.answer.json`), { text, at: new Date().toISOString() })) {
    throw new Error(`Question ${id} already answered`)
  }
}

async function readQuestion(folder: string, id: number) {
  const value = await questions.read(join(folder, `${id}.json`))
  if (!value) throw new Error(`Missing question ${id}`)
  return value
}

/**
 * The open questions that may hold a row. One that cannot be read throws, since the row it holds is unknown and
 * must not start unanswered. One added without a row is left out instead, so its file can block nothing.
 */
export async function listRowQuestions(state: string) {
  const folder = join(state, 'questions')
  const files = await questionFiles(folder)
  const present = new Set(files.filter(file => file.isFile()).map(file => file.name))
  const result = []
  for (const id of numbers(files.map(file => file.name))) {
    if (present.has(`${id}.answer.json`)) continue
    try {
      result.push({ id, row: (await readQuestion(folder, id)).row })
    } catch (error) {
      if (!(error instanceof RecordUnreadable) || !present.has(holdsNoRow(id))) throw error
    }
  }
  return result
}

/** Every open question, or with `all` the answered ones too. One that cannot be read is listed with the reason. */
export async function listQuestions(state: string, all = false) {
  const folder = join(state, 'questions')
  const files = await questionFiles(folder)
  // Publishing the validated answer file closes the question atomically.
  // Open listings only need that marker. History still reads the answer itself.
  const published = new Set(files.filter(file => file.isFile()).map(file => file.name))
  const result = []
  for (const id of numbers(files.map(file => file.name))) {
    const answerName = `${id}.answer.json`
    if (!all && published.has(answerName)) continue
    const answer = all ? await answers.read(join(folder, answerName)) : null
    try {
      result.push({ id, ...await readQuestion(folder, id), answer })
    } catch (error) {
      if (!(error instanceof RecordUnreadable)) throw error
      result.push({ id, unreadable: `${error.path}: ${error.reason}` })
    }
  }
  return result
}
