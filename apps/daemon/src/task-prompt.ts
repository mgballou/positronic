import { stat } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'

import { taskBriefText } from '../../../packages/deciding/src/index.js'
import type { FragmentReader } from '../../../packages/deciding/src/prompt.js'
import { readText } from '../../../packages/runtime/src/index.js'

/** What `prompts` in the install config gives every task prompt. */
export type TaskPrompts = {
  /** Opens every task prompt. An adopted instance's done contract lives here. */
  readonly task?: string | undefined
  /** The bounds of a task agent's role, which the daemon sets for every task it starts. */
  readonly role?: string | undefined
  /** Named blocks a row's `fragments` select, over the core's own. */
  readonly fragments?: Readonly<Record<string, string>> | undefined
}

/** A brief that is one line ending `.md`: a file to read, not the instructions themselves. */
const BRIEF_FILE = /^[^\n]+\.md$/

/**
 * The brief a task is sent. A brief naming a Markdown file (relative to the instance folder,
 * as an adopted row's `queue/briefs/<row>.md` is) is replaced by that file's text under a line
 * naming its full path, because the task starts in its own folder and cannot open the path
 * as written. Any other brief, or one whose file is not there, is sent as written.
 */
export async function briefText(brief: string, folder: string): Promise<string> {
  const trimmed = brief.trim()
  if (!BRIEF_FILE.test(trimmed)) return brief
  const path = isAbsolute(trimmed) ? trimmed : resolve(folder, trimmed)
  const file = await stat(path).catch(() => null)
  if (file === null || !file.isFile()) return brief
  const text = await readText(path)
  if (text === null || text.trim() === '') return brief
  return `Your brief, from ${path}:\n\n${text.trimEnd()}`
}

/**
 * The whole prompt a task starts with: the config's opening text, the role's bounds, the selected
 * fragments, then the brief. Given the task's id, the brief opens by naming it, as core's task
 * brief did ("You are the agent for task {task}"), because an adopted done contract says to write
 * `<task-id>` and nothing else in the prompt says it plainly.
 */
export async function taskPromptText(brief: string, reader: FragmentReader, folder: string, prompts: TaskPrompts = {}, task?: string): Promise<string> {
  const text = await briefText(brief, folder)
  const body = taskBriefText(task === undefined ? text : `You are the agent for task ${task}.\n\n${text}`, reader, prompts.fragments ?? {})
  return [prompts.task?.trimEnd(), prompts.role, body].filter((part) => part !== undefined).join('\n\n')
}
