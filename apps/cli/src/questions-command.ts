import { parseArgs } from 'node:util'
import { addQuestion, answerQuestion, listQuestions } from '../../../packages/runtime/src/questions.js'
import { stateDir } from './control.js'
import { readConfig } from './install-config.js'

export const questionsUsage = 'questions [list [--all] | add <words> --recommend <answer> [--row <id>] | answer <number> <words>] [--folder <folder>]'

export async function questionsCommand(args: string[]): Promise<string> {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true, options: {
      folder: { type: 'string' }, recommend: { type: 'string' }, row: { type: 'string' }, all: { type: 'boolean' },
    },
  })
  const [verb = 'list', ...rest] = positionals
  const config = await readConfig(values.folder ?? '.')
  const state = stateDir(config.name, process.env)
  const usage = new Error('usage: positronic ' + questionsUsage)
  if (verb === 'add') {
    const text = rest.join(' ')
    if (values.all || !text.trim() || !values.recommend?.trim() || values.row?.trim() === '') throw usage
    const id = await addQuestion(state, config.scope.vault, { text, recommendation: values.recommend, row: values.row ?? null })
    return `${id}. ${text}\n`
  }
  if (values.recommend !== undefined || values.row !== undefined) throw usage
  if (verb === 'answer') {
    const number = rest.shift() ?? ''
    const text = rest.join(' ')
    if (values.all || !/^[1-9]\d*$/.test(number) || !text.trim()) throw usage
    await answerQuestion(state, Number(number), text)
    return `Answered question ${number}.\n`
  }
  if (verb !== 'list' || rest.length) throw usage
  const rows = await listQuestions(state, values.all)
  return rows.map((question) => {
    if ('unreadable' in question) return `${question.id}. Cannot be read: ${question.unreadable}\n`
    const { id, text, recommendation, row, answer } = question
    return `${id}. ${text}${row ? ' (row ' + row + ')' : ''}\n   Recommended: ${recommendation}\n` +
      (answer ? `   Answered ${answer.at}: ${answer.text}\n` : '')
  }).join('') || 'No open questions.\n'
}
