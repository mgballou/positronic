import { mkdir, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { readText } from './files.js'
import { recordFile } from './repository.js'

const words = z.string().regex(/\S/)
const question = z.strictObject({ text: words, recommendation: words, row: words.nullable() })
const questions = recordFile(question)
const answers = recordFile(z.strictObject({ text: words, at: z.iso.datetime() }))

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
  let last = numbers((await questionFiles(folder)).map(file => file.name)).at(-1) ?? 0
  // Recaps key decisions by number, including those already on the page.
  const page = await readText(join(vault, 'Decisions.md')) ?? ''
  for (const match of page.matchAll(/^[ \t]*(?:\*\*[ \t]*(?:~~[ \t]*)?(\d+)(?!\d)|(\d+)[.)](?=[ \t]|$))/gm)) {
    last = Math.max(last, Number(match[1] ?? match[2]))
  }
  while (last < Number.MAX_SAFE_INTEGER) {
    last++
    if (await questions.create(join(folder, `${last}.json`), value)) return last
  }
  throw new Error('No question numbers left')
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
    const value = await questions.read(join(folder, `${id}.json`))
    if (!value) throw new Error(`Missing question ${id}`)
    result.push({ id, ...value, answer })
  }
  return result
}
