import { mkdir, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { readText } from './files.js'
import { recordFile } from './repository.js'

const words = z.string().regex(/\S/)
const question = z.strictObject({ text: words, recommendation: words, row: words.nullable() })
const questions = recordFile(question)
const answers = recordFile(z.strictObject({ text: words, at: z.iso.datetime() }))

async function numbers(folder: string): Promise<number[]> {
  const files = await readdir(folder).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  return files.filter(file => /^[1-9]\d*\.json$/.test(file))
    .map(file => Number(file.slice(0, -5))).sort((a, b) => a - b)
}

// Keep both records forever. Atomic creation settles simultaneous adds and answers.
export async function addQuestion(state: string, vault: string, value: z.infer<typeof question>): Promise<number> {
  const folder = join(state, 'questions')
  await mkdir(folder, { recursive: true })
  let last = (await numbers(folder)).at(-1) ?? 0
  // Recaps key decisions by number, including those already on the page.
  const page = await readText(join(vault, 'Decisions.md')) ?? ''
  for (const match of page.matchAll(/^\s*\*\*\s*(?:~~)?\s*(\d{1,5})(?!\d)/gm)) last = Math.max(last, Number(match[1]))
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
  const result = []
  for (const id of await numbers(folder)) {
    const answer = await answers.read(join(folder, `${id}.answer.json`))
    if (answer && !all) continue
    const value = await questions.read(join(folder, `${id}.json`))
    if (!value) throw new Error(`Missing question ${id}`)
    result.push({ id, ...value, answer })
  }
  return result
}
