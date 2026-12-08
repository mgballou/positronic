/**
 * **How another agent asks an instance something.** One route, three reasons.
 *
 * An instance may declare its own command (`askRoute`). Without one, the
 * generated skill sends through `positronic contact`, which saves the message,
 * waits until the chat is idle with nothing typed in it, and types one line
 * naming the sender and the saved file. This module holds the route's shape,
 * the skill text, and what the contact command reads and writes; the CLI does
 * the files and the terminal.
 */

export const ASK_KINDS = ['needs-info', 'blocked', 'done'] as const
export type AskKind = (typeof ASK_KINDS)[number]
export const isAskKind = (value: string): value is AskKind => (ASK_KINDS as readonly string[]).includes(value)

/** An argument list, never one shell string, so a message cannot break out of its quoting. */
export type AskRoute = readonly string[]

const SLOTS = { '{sender}': 'HERDR_PANE_ID', '{kind}': 'KIND', '{text}': 'MESSAGE' } as const
const SLOT = /(\{sender\}|\{kind\}|\{text\})/
const CONTROL = /\p{Cc}/u

/** Why a declared `askRoute` cannot be used, or `null` when it can. */
export const whyAskRouteInvalid = (value: unknown): string | null => {
  if (!Array.isArray(value)) return 'it must be a list of arguments, not one string'
  const route: readonly unknown[] = value
  if (!route.every((part): part is string => typeof part === 'string' && !CONTROL.test(part))) {
    return 'every argument must be a string without line breaks or other control characters'
  }
  const program = route[0]
  if (program === undefined || program.trim() === '' || SLOT.test(program)) return 'it must start with the program to run'
  const missing = Object.keys(SLOTS).filter((slot) => !route.some((part) => part.includes(slot)))
  return missing.length === 0 ? null : `it is missing ${missing.join(' and ')}`
}

const PLAIN_WORD = /^[A-Za-z0-9_./:=,@%+-]+$/
const quote = (word: string): string => (PLAIN_WORD.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`)

/** One argument as the skill writes it: literals quoted, slots as the variables the skill sets, `~/` as home. */
const shellArgument = (argument: string): string => {
  const home = argument.startsWith('~/')
  const rest = (home ? argument.slice(2) : argument)
    .split(SLOT)
    .filter((part) => part !== '')
    .map((part) => (part in SLOTS ? `"$${SLOTS[part as keyof typeof SLOTS]}"` : quote(part)))
    .join('')
  if (home) return `"$HOME"/${rest}`
  return rest === '' ? "''" : rest
}

export type SkillValues = {
  readonly name: string
  readonly session: string
  readonly folder: string
  /** The installed `positronic` executable, when the instance records one. */
  readonly runtime?: string | undefined
  readonly askRoute?: AskRoute | undefined
}

const sendBlock = (values: SkillValues): string => {
  const command = values.askRoute !== undefined
    ? values.askRoute.map(shellArgument).join(' ')
    : [quote(values.runtime ?? 'positronic'), 'contact', '--folder', quote(values.folder),
        '--kind', '"$KIND"', '--from', '"$HERDR_PANE_ID"', '--text="$MESSAGE"'].join(' ')
  return `KIND=needs-info
IFS= read -r -d '' MESSAGE <<'END_OF_MESSAGE' || true
<your message>
END_OF_MESSAGE
${command}`
}

const deliveryText = (values: SkillValues): string => values.askRoute !== undefined
  ? `This instance declares its own route, so that command decides how the message
arrives. If it fails, report the error it prints; do not send another way.`
  : `The command saves the message in the instance folder. It waits until the chat is
idle with nothing typed in its input box, then types one line that names your
pane and the saved file. Exit status 75 means saved but not yet delivered: run
the same command again later. Any other failure: report what it prints.`

/** The release's skill template filled in for one instance. */
export const renderAskingSkill = (template: string, values: SkillValues): string => {
  const slots: Readonly<Record<string, string>> = {
    '@NAME@': values.name,
    '@SESSION@': values.session,
    '@FOLDER@': values.folder,
    '@SEND@': sendBlock(values),
    '@DELIVERY@': deliveryText(values),
  }
  // One pass, so a value that holds a placeholder is not filled in again.
  return template.replace(/@(?:NAME|SESSION|FOLDER|SEND|DELIVERY)@/g, (slot) => slots[slot] ?? slot)
}

/** The skill shipped before installs recorded a digest of what they wrote. */
const EARLIER_SKILL = `---
name: asking-@NAME@
description: Ask @NAME@ about its decisions, requirements, or declared instance scope before rediscovering them.
---

Read @FOLDER@/CAPABILITIES.md for the instance's current abilities and scope.
Send one concise, self-contained question to its chat in its own session:

\`\`\`sh
herdr --session @SESSION@ agent prompt @NAME@ '<question>' --wait --timeout 60000
\`\`\`

Quote the question as a shell argument. Read the reply with
\`herdr --session @SESSION@ agent read @NAME@ --source recent-unwrapped --lines 80\`.
If the pane is blocked or unavailable, report that condition; a timeout is not
evidence that the question was not delivered. Avoid duplicate submissions.
`

/** Whether `text` is that earlier skill for `name`, untouched, whatever session and folder it names. */
export const isEarlierAskingSkill = (text: string, name: string): boolean => {
  const folder = /^Read (.+)\/CAPABILITIES\.md for/m.exec(text)?.[1]
  const session = /^herdr --session (\S+) agent prompt/m.exec(text)?.[1]
  return folder !== undefined && session !== undefined
    && renderAskingSkill(EARLIER_SKILL, { name, session, folder }) === text
}

const SENDER = /^[A-Za-z0-9%][A-Za-z0-9._:%-]{0,63}$/
export const isAskSender = (value: string): boolean => SENDER.test(value)

/** The herdr session a sender sits in, read from its socket path; a pane id alone is no address. */
export const sessionFromSocket = (socket: string | undefined): string | undefined => {
  if (socket === undefined || socket === '') return undefined
  const named = /\/sessions\/([a-z][a-z0-9_-]{0,31})\/[^/]+$/.exec(socket)
  return named?.[1] ?? 'default'
}

export type Contact = {
  readonly instance: string
  readonly kind: AskKind
  readonly sender: string
  readonly session?: string | undefined
  readonly text: string
}

const label = (contact: Contact): string =>
  `from ${contact.sender}${contact.session === undefined ? '' : ` in ${contact.session}`}`

const NOT_THE_PERSON: Readonly<Record<AskKind, string>> = {
  'needs-info': 'Answer its question in',
  blocked: 'It needs your action; see',
  done: 'Its final report is',
}

/**
 * The only line ever typed into the chat. It says an agent sent it, because a
 * bare instruction there reads as the person's own.
 */
export const contactLine = (contact: Contact, path: string): string =>
  `${label(contact)} (an agent, not the person): ${contact.kind}. ${NOT_THE_PERSON[contact.kind]} ${path}`

/** The durable copy the chat reads. */
export const contactNote = (contact: Contact, sentAt: string): string => {
  const reply = contact.kind === 'done' || contact.session === undefined ? '' : `
Answer it in its own pane:
herdr --session ${contact.session} agent prompt ${contact.sender} 'from ${contact.instance}: <answer>'
`
  return `An agent sent this, not the person.

from: ${contact.sender}
session: ${contact.session ?? 'unknown'}
kind: ${contact.kind}
sent: ${sentAt}

${contact.text.trim()}
${reply}`
}

/** One terminal row without its escape codes; `shown: 'typed'` also drops dim runs, since a suggestion is not a draft. */
const rowText = (line: string, shown: 'typed' | 'all'): string => {
  let dim = false
  let out = ''
  for (const piece of line.split(/(\x1b\[[0-9;:?<>=]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\))/)) {
    if (!piece.startsWith('\x1b')) {
      if (!dim || shown === 'all') out += piece
      continue
    }
    if (!piece.startsWith('\x1b[') || !piece.endsWith('m')) continue
    const codes = piece.slice(2, -1).split(/[;:]/)
    for (let index = 0; index < codes.length; index += 1) {
      const code = codes[index]
      if (code === '' || code === '0' || code === '22') dim = false
      else if (code === '2') dim = true
      // An extended color carries its own numbers; a 2 among them is not dim.
      else if (code === '38' || code === '48' || code === '58') index += codes[index + 1] === '5' ? 2 : 4
    }
  }
  return out.trimEnd()
}

const isRule = (line: string): boolean => {
  const text = line.trim()
  // The upper rule may carry a label: `──────── name ─`.
  return text.startsWith('─'.repeat(8)) && text.endsWith('─')
}

/** The text between the last two rules, when it opens with the harness's prompt mark. */
const ruledBox = (lines: readonly string[], mark: string): string | null => {
  const bottom = lines.findLastIndex(isRule)
  const top = lines.slice(0, Math.max(bottom, 0)).findLastIndex(isRule)
  const head = lines[top + 1]?.trimStart()
  if (top < 0 || head === undefined || top + 1 >= bottom || !head.startsWith(mark)) return null
  return [head.slice(mark.length), ...lines.slice(top + 2, bottom)].map((line) => line.trim()).join('\n').trim()
}

/**
 * Codex draws no rules: its input is the last `›` row and the rows indented under
 * it. An empty box shows a dim suggestion, so a bare `›` is a draft that starts
 * with a blank row, which cannot be told from what Codex prints below.
 */
const codexBox = (lines: readonly string[], rows: readonly string[]): string | null => {
  const top = lines.findLastIndex((line) => line.startsWith('›'))
  if (top < 0) return null
  const below = lines.slice(top + 1)
  const end = below.findIndex((line) => !line.startsWith('  '))
  const draft = [lines[top]!.slice(1), ...below.slice(0, end < 0 ? below.length : end)].map((line) => line.trim()).join('\n').trim()
  return draft === '' && rowText(rows[top]!, 'all').slice(1).trim() === '' ? null : draft
}

const BOXES: Readonly<Record<string, (lines: readonly string[], rows: readonly string[]) => string | null>> = {
  claude: (lines) => ruledBox(lines, '❯'),
  agy: (lines) => ruledBox(lines, '>'),
  codex: codexBox,
}

/** Whether Positronic can see what is typed into this harness's input box. */
export const readsChatBox = (harness: string): boolean => Object.hasOwn(BOXES, harness)

/** What is typed in the chat's input box, `''` when empty, or `null` when no box can be read. */
export const chatDraft = (harness: string, screen: string): string | null => {
  if (!readsChatBox(harness)) return null
  const rows = screen.split('\n')
  return BOXES[harness]!(rows.map((row) => rowText(row, 'typed')), rows)
}
